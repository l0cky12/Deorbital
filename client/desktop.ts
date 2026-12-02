import { execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { Action, ActionResult, Button, Direction, Screenshot } from "../src/devices/actions.ts";
import { readNeverCapture } from "./config.ts";
import type { Rect, WindowId, X11 } from "./x11.ts";

/** Screenshots are scaled down to fit this box, which keeps them small for the model. Research used 1280 by 800. */
export const MAX_SHOT = { width: 1280, height: 800 };
const JPEG_QUALITY = 70;
/** How long the screen gets to react to input before the screenshot that follows it. */
const SETTLE_MS = 150;
const TYPE_DELAY_MS = 12;
const RELEASE_AFTER_MS = 50;

const BUTTONS: Record<Button, string> = { left: "1", middle: "2", right: "3" };
const WHEEL: Record<Direction, string> = { up: "4", down: "5", left: "6", right: "7" };

type Size = { width: number; height: number };

/** The screenshot size for a screen: the screen scaled down, never up, to fit `MAX_SHOT`. */
export function shotSize(screen: Size): Size {
  const scale = Math.min(1, MAX_SHOT.width / screen.width, MAX_SHOT.height / screen.height);
  return { width: Math.max(1, Math.round(screen.width * scale)), height: Math.max(1, Math.round(screen.height * scale)) };
}

/** Runs a command and resolves with its output. Rejects when it fails, or with an AbortError when `signal` aborts. */
function run(command: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env, signal, encoding: "utf8" }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (signal.aborted) return reject(signal.reason);
      reject(Object.assign(new Error(`${command} failed: ${stderr.trim() || err.message}`), { code: (err as { code?: unknown }).code, stderr }));
    });
  });
}

/** Escapes text for xdotool's POSIX extended regular expressions, so a never-capture line matches as plain text. */
const literal = (text: string): string => text.replace(/[.[\]()*+?{}|^$\\]/g, "\\$&");

/**
 * The screen, as the bot sees and drives it: actions in screenshot pixels, carried out with xdotool and ImageMagick.
 * `env` is the environment those run in, and its DISPLAY must be the display `x` is connected to.
 */
export function createDesktop(x: X11, opts: { home: string; env: NodeJS.ProcessEnv; banner?: WindowId }) {
  const { env } = opts;
  const screen = x.screen;
  const shot = shotSize(screen);

  /** Screenshot pixel to screen pixel: the screen pixel under the middle of the screenshot pixel. */
  function toScreen(px: number, py: number): { x: number; y: number } {
    if (px >= shot.width || py >= shot.height) throw new Error(`(${px}, ${py}) is outside the screenshot, which is ${shot.width} by ${shot.height}`);
    return {
      x: Math.min(screen.width - 1, Math.floor(((px + 0.5) * screen.width) / shot.width)),
      y: Math.min(screen.height - 1, Math.floor(((py + 0.5) * screen.height) / shot.height)),
    };
  }

  /** The visible top-level windows on the owner's never-capture list, and where they are. */
  async function privateWindows(signal: AbortSignal): Promise<Map<WindowId, Rect>> {
    const rules = readNeverCapture(opts.home);
    const found = new Map<WindowId, Rect>();
    if (rules.length === 0) return found;
    const pattern = rules.map(literal).join("|");
    const ids = new Set<number>();
    for (const field of ["--name", "--class", "--classname"]) {
      try {
        for (const line of (await run("xdotool", ["search", "--onlyvisible", field, "--", pattern], env, signal)).split("\n")) if (line.trim()) ids.add(Number(line));
      } catch (err) {
        // xdotool search exits 1, silently, when nothing matches. Anything else must not pass as "no private windows".
        const { code, stderr } = err as { code?: unknown; stderr?: string };
        if (code !== 1 || stderr?.trim()) throw err;
      }
    }
    for (const id of ids) {
      const top = await x.topLevelOf(id);
      if (top !== opts.banner && !found.has(top)) found.set(top, await x.rectOf(top));
    }
    return found;
  }

  async function refuseIfPrivate(at: { x: number; y: number }, signal: AbortSignal): Promise<void> {
    for (const r of (await privateWindows(signal)).values()) {
      if (at.x >= r.x && at.x < r.x + r.width && at.y >= r.y && at.y < r.y + r.height) throw new Error("that point is on a window the owner never shows to the bot");
    }
  }

  async function refuseIfTypingIntoPrivate(signal: AbortSignal): Promise<void> {
    const target = await x.keyboardTarget();
    if (target !== undefined && (await privateWindows(signal)).has(target)) throw new Error("the keyboard is on a window the owner never shows to the bot");
  }

  /** The whole screen as a JPEG scaled to `shot`, with every never-capture window painted black. */
  async function screenshot(signal: AbortSignal): Promise<Screenshot> {
    const blank = [...(await privateWindows(signal)).values()].flatMap((r) => ["-draw", `rectangle ${r.x},${r.y} ${r.x + r.width - 1},${r.y + r.height - 1}`]);
    const data = await new Promise<Buffer>((resolve, reject) => {
      const grab = spawn("import", ["-silent", "-window", "root", "miff:-"], { env, signal, stdio: ["ignore", "pipe", "pipe"] });
      const convert = spawn("convert", ["miff:-", "-fill", "black", ...blank, "-resize", `${shot.width}x${shot.height}!`, "-quality", String(JPEG_QUALITY), "jpeg:-"], {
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
    return { mime: "image/jpeg", data: data.toString("base64"), width: shot.width, height: shot.height };
  }

  async function xdotool(args: string[], signal: AbortSignal): Promise<void> {
    await run("xdotool", args, env, signal);
    await sleep(SETTLE_MS, undefined, { signal });
  }

  async function carryOut(action: Action, signal: AbortSignal): Promise<void> {
    switch (action.type) {
      case "screenshot":
        return;
      case "click": {
        const at = toScreen(action.x, action.y);
        await refuseIfPrivate(at, signal);
        return xdotool(["mousemove", String(at.x), String(at.y), "click", BUTTONS[action.button ?? "left"]], signal);
      }
      case "double_click": {
        const at = toScreen(action.x, action.y);
        await refuseIfPrivate(at, signal);
        return xdotool(["mousemove", String(at.x), String(at.y), "click", "--repeat", "2", "--delay", "80", "1"], signal);
      }
      case "move": {
        const at = toScreen(action.x, action.y);
        await refuseIfPrivate(at, signal);
        return xdotool(["mousemove", String(at.x), String(at.y)], signal);
      }
      case "scroll": {
        const at = toScreen(action.x, action.y);
        await refuseIfPrivate(at, signal);
        return xdotool(["mousemove", String(at.x), String(at.y), "click", "--repeat", String(action.amount), "--delay", "30", WHEEL[action.direction]], signal);
      }
      case "type":
        await refuseIfTypingIntoPrivate(signal);
        return xdotool(["type", "--delay", String(TYPE_DELAY_MS), "--", action.text], signal);
      case "key":
        await refuseIfTypingIntoPrivate(signal);
        return xdotool(["key", action.keys], signal);
      case "wait":
        return void (await sleep(action.ms, undefined, { signal }));
    }
  }

  return {
    screen,
    shot,
    /** The screen's size now, when it is no longer the size this desktop maps screenshots to. */
    async resized(): Promise<{ width: number; height: number } | undefined> {
      const now = await x.rectOf(x.root);
      return now.width === screen.width && now.height === screen.height ? undefined : { width: now.width, height: now.height };
    },
    /**
     * Carries out one action and takes the screenshot after it. A refusal or a failed tool is an `ok: false` result.
     * Rejects only when `signal` aborts, because then nobody wants the result, and only once every key and button the
     * stopped action held down is let go.
     */
    async act(action: Action, signal: AbortSignal): Promise<ActionResult> {
      try {
        await carryOut(action, signal);
        return { ok: true, screenshot: await screenshot(signal) };
      } catch (err) {
        if (!signal.aborted) return { ok: false, error: err instanceof Error ? err.message : String(err) };
        await sleep(RELEASE_AFTER_MS); // xdotool has exited; let the server take what it sent before it died
        await x.releaseHeld();
        throw signal.reason;
      }
    },
  };
}

export type Desktop = ReturnType<typeof createDesktop>;
