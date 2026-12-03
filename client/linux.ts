import { execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { Button, Direction } from "../src/devices/actions.ts";
import { LINUX_PLATFORM, type Backend, type Point, type Rect, type Size, type WindowId } from "./backend.ts";
import { KEYBOARD_HELD } from "./desktop.ts";
import type { X11 } from "./x11.ts";

const JPEG_QUALITY = 70;
const RELEASE_AFTER_MS = 50;
const TYPE_GAP_MS = 12;
const XK_RETURN = 0xff0d;
const XK_TAB = 0xff09;
const BUTTONS: Record<Button, string> = { left: "1", middle: "2", right: "3" };
const WHEEL: Record<Direction, string> = { up: "4", down: "5", left: "6", right: "7" };

/** Runs a command and resolves with its output. Rejects when it fails, or with `signal.reason` when `signal` aborts. */
function run(command: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { env, signal, encoding: "utf8" }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (signal.aborted) return reject(signal.reason);
      reject(Object.assign(new Error(`${command} failed: ${stderr.trim() || err.message}`), { code: (err as { code?: unknown }).code, stderr }));
    });
    child.stdin?.on("error", () => {}); // a command that exits before reading its input is reported by its exit code
    child.stdin?.end();
  });
}

/**
 * The keysym for each character, as xdotool picks them: Latin-1 as itself and the rest of Unicode as a Unicode keysym.
 * A line break, "\n", "\r" or "\r\n", is Return, which GTK text views take as a new line, and a tab is Tab.
 */
function keysymsOf(text: string): number[] {
  return [...text.replace(/\r\n?/g, "\n")].map((ch) => {
    const code = ch.codePointAt(0)!;
    if (ch === "\n") return XK_RETURN;
    if (ch === "\t") return XK_TAB;
    return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) ? code : 0x01000000 + code;
  });
}

/** Why typing stopped part way. The Windows client says the same. */
export const KEYBOARD_MOVED = "the keyboard moved to another window during the action, so the rest was not typed";

/** Escapes text for xdotool's POSIX extended regular expressions, so a never-capture line matches as plain text. */
const literal = (text: string): string => text.replace(/[.[\]()*+?{}|^$\\]/g, "\\$&");

/**
 * Linux on X11: the screen, the stop key, the banner and typing through `x`, the rest of the input through xdotool and
 * screenshots through ImageMagick. `env` is the environment those run in, and its DISPLAY must be the display `x` is connected to.
 */
export function x11Backend(x: X11, env: NodeJS.ProcessEnv): Backend {
  let banner: { window: WindowId; remove(): void } | undefined;
  const xdotool = (args: string[], signal: AbortSignal): Promise<string> => run("xdotool", args, env, signal);
  const mouseTo = (at: Point): string[] => ["mousemove", String(at.x), String(at.y)];

  return {
    platform: LINUX_PLATFORM,
    screen: x.screen,

    async privateWindows(rules: string[], signal: AbortSignal): Promise<Map<WindowId, Rect>> {
      const found = new Map<WindowId, Rect>();
      if (rules.length === 0) return found;
      const pattern = rules.map(literal).join("|");
      const ids = new Set<number>();
      for (const field of ["--name", "--class", "--classname"]) {
        try {
          for (const line of (await xdotool(["search", "--onlyvisible", field, "--", pattern], signal)).split("\n")) if (line.trim()) ids.add(Number(line));
        } catch (err) {
          // xdotool search exits 1, silently, when nothing matches. Anything else must not pass as "no private windows".
          const { code, stderr } = err as { code?: unknown; stderr?: string };
          if (code !== 1 || stderr?.trim()) throw err;
        }
      }
      for (const id of ids) {
        const top = await x.topLevelOf(id);
        if (top !== banner?.window && !found.has(top)) found.set(top, await x.rectOf(top));
      }
      return found;
    },

    async keyboardTarget() {
      if (await x.keyboardGrabbed()) throw new Error(KEYBOARD_HELD);
      return x.keyboardTarget();
    },

    async windowAt(at) {
      const top = await x.windowAt(at, banner?.window);
      return top === x.root ? undefined : top;
    },
    describe: (window) => x.describe(window),

    async capture(size: Size, blank: Rect[], signal: AbortSignal): Promise<Buffer> {
      const draw = blank.flatMap((r) => ["-draw", `rectangle ${r.x},${r.y} ${r.x + r.width - 1},${r.y + r.height - 1}`]);
      return new Promise<Buffer>((resolve, reject) => {
        const grab = spawn("import", ["-silent", "-window", "root", "miff:-"], { env, signal, stdio: ["ignore", "pipe", "pipe"] });
        const convert = spawn("convert", ["miff:-", "-fill", "black", ...draw, "-resize", `${size.width}x${size.height}!`, "-quality", String(JPEG_QUALITY), "jpeg:-"], {
          env,
          signal,
          stdio: ["pipe", "pipe", "pipe"],
        });
        grab.stdout.pipe(convert.stdin);
        const out: Buffer[] = [];
        const errors: string[] = [];
        convert.stdout.on("data", (b: Buffer) => out.push(b));
        grab.stderr.on("data", (b: Buffer) => errors.push(b.toString()));
        convert.stderr.on("data", (b: Buffer) => errors.push(b.toString()));
        let grabCode: number | null = null;
        grab.on("close", (code) => (grabCode = code));
        grab.on("error", reject);
        convert.on("error", reject);
        convert.stdin.on("error", () => {}); // convert closing early is reported by its exit code
        convert.on("close", (code) => {
          if (signal.aborted) return reject(signal.reason);
          if (code === 0 && grabCode !== 1) resolve(Buffer.concat(out));
          else reject(new Error(`the screenshot failed: ${errors.join("").trim() || `exit code ${code}`}`));
        });
      });
    },

    async click(at, button, count, signal) {
      const repeat = count === 2 ? ["--repeat", "2", "--delay", "80"] : [];
      await xdotool([...mouseTo(at), "click", ...repeat, BUTTONS[button]], signal);
    },
    async move(at, signal) {
      await xdotool(mouseTo(at), signal);
    },
    async scroll(at, direction, amount, signal) {
      await xdotool([...mouseTo(at), "click", "--repeat", String(amount), "--delay", "30", WHEEL[direction]], signal);
    },
    async type(text, signal) {
      const keysyms = keysymsOf(text);
      if ((await x.typeWhileFocused(await x.keyboardTarget(), keysyms, TYPE_GAP_MS, signal)) < keysyms.length) throw new Error(KEYBOARD_MOVED);
    },
    async key(keys, signal) {
      await xdotool(["key", keys], signal);
    },

    async releaseHeld() {
      await sleep(RELEASE_AFTER_MS); // xdotool was killed mid-action; let the X server take what it sent before it died
      await x.releaseHeld();
    },

    async resized(): Promise<Size | undefined> {
      const now = await x.rectOf(x.root);
      return now.width === x.screen.width && now.height === x.screen.height ? undefined : { width: now.width, height: now.height };
    },

    grabStopKey: (onPress) => x.grabStopKey(onPress),
    async showBanner(text: string): Promise<void> {
      banner = await x.showBanner(text);
    },
    lost: x.lost.then(() => "The X display closed, so the client stopped."),
    close: () => x.close(),
  };
}
