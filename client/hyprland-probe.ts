import { writeFileSync } from "node:fs";
import type { Button, Direction } from "../src/devices/actions.ts";
import { DEFAULT_SANDBOX, HyprlandError, hyprland, imageToLayout, logicalSize } from "./hyprland.ts";

// A diagnostic for the Hyprland desktop tools, one command per run, JSON on stdout. This is the phase 1 spike: it is not
// the laptop client and has no pairing, no link and no network. Run it as the signed-in user inside the Hyprland session:
//
//   node client/hyprland-probe.ts <command> [arguments]       (set DEORBITAL_SANDBOX to use another workspace name)
//
//   monitors                         every monitor: size, scale, rotation, position, the workspace showing on it
//   convert <monitor> <px> <py>      the pointer position for a pixel of that monitor's screenshot (no desktop input)
//   shot <monitor> <file.jpg>        a screenshot of the monitor, only while the sandbox workspace is showing on it
//   move <monitor> <px> <py>         pointer to a screenshot pixel, then read back
//   click [left|middle|right]        click where the pointer is
//   scroll <up|down|left|right> <n>  wheel steps, 1 to 100
//   type <text>                      type into the focused window ("\n" in the text is Return)
//   key <name>                       one plain key such as Return, Tab, Escape or Left
//   window                           the focused window: class, title, position, size, workspace
//   copy <text> | paste              the clipboard
//   bench <monitor> <n>              n screenshots and n move+click pairs, with min, median and max milliseconds

const sandbox = process.env.DEORBITAL_SANDBOX || DEFAULT_SANDBOX;
const h = hyprland(undefined, sandbox);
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

async function run(): Promise<unknown> {
  switch (command) {
    case "monitors":
      return (await h.monitors()).map((m) => ({ ...m, logical: logicalSize(m) }));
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
      const { ms } = await timed(() => h.click((args[0] ?? "left") as Button));
      return { ok: true, ms };
    }
    case "scroll": {
      need(2);
      const { ms } = await timed(() => h.scroll(args[0] as Direction, whole(args[1])));
      return { ok: true, ms };
    }
    case "type": {
      need(1);
      const { ms } = await timed(() => h.type(args[0]!.replace(/\\n/g, "\n")));
      return { ok: true, ms };
    }
    case "key": {
      need(1);
      const { ms } = await timed(() => h.key(args[0]!));
      return { ok: true, ms };
    }
    case "bench": {
      need(2);
      const n = whole(args[1]);
      const stats = (xs: number[]) => {
        const sorted = [...xs].sort((a, b) => a - b);
        const round = (v: number) => Math.round(v * 10) / 10;
        return { n: xs.length, min: round(sorted[0]!), median: round(sorted[Math.floor(sorted.length / 2)]!), max: round(sorted[sorted.length - 1]!) };
      };
      const shots: number[] = [];
      const clicks: number[] = [];
      const moves: number[] = [];
      for (let i = 0; i < n; i++) shots.push((await timed(() => h.screenshot(args[0]!))).ms);
      for (let i = 0; i < n; i++) {
        moves.push((await timed(() => h.move(args[0]!, 500 + i, 400))).ms);
        clicks.push((await timed(() => h.click())).ms);
      }
      return { monitor: args[0], screenshotMs: stats(shots), moveMs: stats(moves), clickMs: stats(clicks) };
    }
    case "window":
      return (await h.activeWindow()) ?? null;
    case "copy":
      need(1);
      await h.copy(args[0]!);
      return { ok: true };
    case "paste":
      return { ok: true, text: await h.paste() };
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
