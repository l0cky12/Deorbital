import { writeFileSync } from "node:fs";
import { parseStep, type Button, type Direction } from "../src/devices/actions.ts";
import { clientHome } from "./config.ts";
import { createDesktop } from "./desktop.ts";
import { HyprlandError, hyprland, imageToLayout, logicalSize, unknownLayers } from "./hyprland.ts";
import { openHyprlandBackend } from "./hyprland-backend.ts";
import { readHyprlandConfig } from "./hyprland-config.ts";
import { createSteps } from "./steps.ts";

// A diagnostic for the Hyprland desktop tools, one command per run, JSON on stdout. It is not the laptop client and has
// no pairing, no link and no network. Run it as the signed-in user inside the Hyprland session:
//
//   node client/hyprland-probe.ts <command> [arguments]
//
// It reads the same settings as the client: DEORBITAL_SANDBOX, DEORBITAL_MONITOR and DEORBITAL_ALLOWED_LAYERS (names of
// the top and overlay layers that never take the keyboard, separated by commas; empty means none), or hyprland.json in
// the client's home. With no list of allowed layers every input is refused.
//
// The tools, one by one (the runbook checks each against what a real window received):
//   monitors                                every monitor: size, scale, rotation, position, the workspace showing on it
//   layers                                  the top and overlay layers that are up now, and which of them are not allowed
//   convert <monitor> <px> <py>             the pointer position for a pixel of that monitor's screenshot (sends nothing)
//   shot <monitor> <file.jpg>               a screenshot of the monitor, only while the sandbox workspace is showing on it
//   move <monitor> <px> <py>                pointer to a screenshot pixel, then read back
//   click <monitor> <px> <py> [button] [n]  move, read the pointer back, click n times (1 or 2)
//   scroll <monitor> <px> <py> <dir> <n>    n wheel steps (1 to 50), one notch each
//   type <monitor>                          type the text on standard input into the focused window ("\n" is Return)
//   key <monitor> <keys>                    a key or a combination such as ctrl+s, if the key policy and your binds allow it
//   release                                 let go of every modifier
//   window                                  the focused window: class, title, position, size, workspace
//   copy | paste                            the clipboard: copy takes its text on standard input
//   bench <monitor> <n>                     n screenshots and n move+click pairs, with min, median and max milliseconds
//
// The laptop's own actions, through the Backend, the screenshot-pixel mapping and the shared checks, the way the client
// runs them. The step is JSON on standard input, so a secret is never on a command line:
//   step <monitor>                          one `Step` as the server sends it. A screenshot goes to $DEORBITAL_PROBE_SHOT if set.

const [command, ...args] = process.argv.slice(2);

const need = (n: number): void => {
  if (args.length < n) throw new HyprlandError(`${command} needs ${n} argument${n === 1 ? "" : "s"}`);
};
const whole = (value: string | undefined): number => {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new HyprlandError(`${JSON.stringify(value)} is not a whole number`);
  return n;
};
const timed = async <T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> => {
  const started = performance.now();
  const result = await fn();
  return { result, ms: Math.round((performance.now() - started) * 10) / 10 };
};
const stdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

async function run(): Promise<unknown> {
  const home = clientHome();
  const config = readHyprlandConfig(home);
  const sandbox = config.sandbox; // hyprland.json, overridden by DEORBITAL_SANDBOX, as the client reads it
  const h = hyprland(undefined, sandbox, config.allowedLayers);
  switch (command) {
    case "monitors":
      return (await h.monitors()).map((m) => ({ ...m, logical: logicalSize(m) }));
    case "layers": {
      const all = (await h.layers()).filter((l) => l.level >= 2);
      return { allowed: config.allowedLayers ?? null, up: all.map((l) => ({ monitor: l.monitor, level: l.level, namespace: l.namespace, at: l.at, size: l.size })), notAllowed: [...new Set(unknownLayers(all, config.allowedLayers).map((l) => l.namespace))] };
    }
    case "convert": {
      need(3);
      const m = (await h.monitors()).find((x) => x.name === args[0]);
      if (!m) throw new HyprlandError(`no monitor named ${args[0]}`);
      return { monitor: m.name, pixel: { x: whole(args[1]), y: whole(args[2]) }, layout: imageToLayout(m, whole(args[1]), whole(args[2])) };
    }
    case "shot": {
      need(2);
      const { result, ms } = await timed(() => h.screenshot(args[0]!));
      writeFileSync(args[1]!, result.data);
      return { ok: true, monitor: result.monitor, file: args[1], bytes: result.data.length, size: result.size, ms, grimMs: result.ms };
    }
    case "move": {
      need(3);
      const { result, ms } = await timed(() => h.move(args[0]!, whole(args[1]), whole(args[2])));
      return { ok: true, pointer: result, ms };
    }
    case "click": {
      need(3);
      const n = args[4] === undefined ? 1 : whole(args[4]);
      const { ms } = await timed(() => h.click(args[0]!, whole(args[1]), whole(args[2]), (args[3] ?? "left") as Button, n as 1 | 2));
      return { ok: true, ms };
    }
    case "scroll": {
      need(5);
      const { ms } = await timed(() => h.scroll(args[0]!, whole(args[1]), whole(args[2]), args[3] as Direction, whole(args[4])));
      return { ok: true, ms };
    }
    case "type": {
      need(1);
      // The text is on standard input, so it is never on a command line: printf 'hello' | probe type <monitor>
      const typed = (await stdin()).replace(/\\n/g, "\n");
      const { ms } = await timed(() => h.type(args[0]!, typed));
      return { ok: true, ms };
    }
    case "key": {
      need(2);
      const { ms } = await timed(() => h.key(args[0]!, args[1]!));
      return { ok: true, ms };
    }
    case "release":
      await h.releaseModifiers();
      return { ok: true };
    case "bench": {
      need(2);
      const n = whole(args[1]);
      const m = (await h.monitors()).find((x) => x.name === args[0]);
      if (!m) throw new HyprlandError(`no monitor named ${args[0]}`);
      const stats = (xs: number[]) => {
        const sorted = [...xs].sort((a, b) => a - b);
        const round = (v: number) => Math.round(v * 10) / 10;
        return { n: xs.length, min: round(sorted[0]!), median: round(sorted[Math.floor(sorted.length / 2)]!), max: round(sorted[sorted.length - 1]!) };
      };
      const shots: number[] = [];
      const clicks: number[] = [];
      for (let i = 0; i < n; i++) shots.push((await timed(() => h.screenshot(args[0]!))).ms);
      // Each click lands inside the focused window, so the point is taken from it and not guessed.
      const w = await h.activeWindow();
      if (!w) throw new HyprlandError("no window has focus to click in");
      const px = Math.max(0, Math.min(logicalSize(m).width - 1, w.at.x - m.x + Math.floor(w.size.width / 2)));
      const py = Math.max(0, Math.min(logicalSize(m).height - 1, w.at.y - m.y + Math.floor(w.size.height / 2)));
      for (let i = 0; i < n; i++) clicks.push((await timed(() => h.click(args[0]!, px, py))).ms);
      return { monitor: args[0], screenshotMs: stats(shots), moveAndClickMs: stats(clicks) };
    }
    case "window":
      return (await h.activeWindow()) ?? null;
    case "copy":
      await h.copy(await stdin()); // on standard input, never a command line
      return { ok: true };
    case "paste":
      return { ok: true, text: await h.paste() };
    case "step": {
      need(1);
      let raw: unknown;
      try {
        raw = JSON.parse(await stdin());
      } catch {
        throw new HyprlandError("the step on standard input is not valid JSON"); // the parser's own message could quote a secret
      }
      const step = parseStep(raw);
      const backend = await openHyprlandBackend({ sandbox, monitor: args[0], allowedLayers: config.allowedLayers, watchMs: 0 });
      try {
        const result = await createSteps(createDesktop(backend, { home }), home).handle(step, new AbortController().signal);
        if ("screenshot" in result && result.ok) {
          if (process.env.DEORBITAL_PROBE_SHOT) writeFileSync(process.env.DEORBITAL_PROBE_SHOT, Buffer.from(result.screenshot.data, "base64"));
          return { ...result, screenshot: { mime: result.screenshot.mime, width: result.screenshot.width, height: result.screenshot.height, bytes: result.screenshot.data.length } };
        }
        return result;
      } finally {
        backend.close();
      }
    }
    default:
      throw new HyprlandError(`unknown command ${JSON.stringify(command)}. See the comment at the top of client/hyprland-probe.ts for the list.`);
  }
}

try {
  console.log(JSON.stringify(await run(), null, 2));
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2));
  process.exitCode = err instanceof HyprlandError ? 2 : 1;
}
