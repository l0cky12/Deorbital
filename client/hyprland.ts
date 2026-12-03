import { execFile, spawn } from "node:child_process";
import type { Button, Direction } from "../src/devices/actions.ts";
import type { Point, Size } from "./backend.ts";

// Phase 1 of the Hyprland client: screenshots, pointer, typing, window reads and the clipboard through grim, hyprctl,
// wlrctl, wtype and wl-clipboard, all as the signed-in user. Nothing here talks to the network, and nothing needs root,
// ydotool or /dev/uinput. Every command goes through one `Exec`, so tests replace the subprocesses.
//
// Coordinates are Hyprland layout (logical) pixels. A screenshot is always taken with `grim -s 1`, so one image pixel is
// one logical pixel and `imageToLayout` is a plain offset by the monitor's own position.

/** Runs a command and resolves with its stdout. Rejects when it exits non-zero or cannot start. */
export type Exec = (command: string, args: string[], input?: string) => Promise<Buffer>;

/** A command or the desktop gave an answer this client cannot use. The message is for the owner. */
export class HyprlandError extends Error {}

/** The action was not carried out because the sandbox workspace is not the one on screen. */
export class NotSandboxError extends HyprlandError {}

export const DEFAULT_SANDBOX = "deorbital-sandbox";
const JPEG_QUALITY = 80;
const COMMAND_TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * wl-copy leaves a background process that serves the clipboard and keeps its stdout and stderr open, so waiting for
 * those to close would wait for the timeout. Its output is ignored and its own exit is what counts.
 */
const runDetached: Exec = (command, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore" });
    const timer = setTimeout(() => child.kill(), COMMAND_TIMEOUT_MS);
    child.on("error", (err) => reject(new HyprlandError(`${command} failed: ${err.message}`)));
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.alloc(0));
      else reject(new HyprlandError(`${command} failed with exit code ${code}`));
    });
  });

export const realExec: Exec = (command, args, input) =>
  command === "wl-copy" ? runDetached(command, args) : new Promise((resolve, reject) => {
    const child = execFile(command, args, { encoding: "buffer", timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const why = stderr.toString().trim() || stdout.toString().trim() || err.message;
      reject(new HyprlandError(`${command} failed: ${why}`));
    });
    child.stdin?.on("error", () => {}); // a command that exits before reading its input is reported by its exit code
    child.stdin?.end(input);
  });

export interface Monitor {
  name: string;
  /** The mode in physical pixels, before scale and rotation. */
  width: number;
  height: number;
  scale: number;
  /** Where the monitor's top-left corner sits in layout pixels. */
  x: number;
  y: number;
  /** Hyprland's wl_output transform: 0 normal, 1 90 degrees, 2 180, 3 270, 4 to 7 the flipped ones. */
  transform: number;
  /** The workspace showing on this monitor. */
  workspace: string;
  focused: boolean;
}

export interface WindowInfo {
  class: string;
  title: string;
  at: Point;
  size: Size;
  workspace: string;
}

/** The size of a monitor in layout pixels: the mode divided by the scale, with width and height swapped for a quarter turn. */
export function logicalSize(m: Pick<Monitor, "width" | "height" | "scale" | "transform">): Size {
  const turned = m.transform % 2 === 1;
  const [w, h] = turned ? [m.height, m.width] : [m.width, m.height];
  return { width: Math.round(w / m.scale), height: Math.round(h / m.scale) };
}

export function parseMonitors(json: string): Monitor[] {
  const rows: unknown = JSON.parse(json);
  if (!Array.isArray(rows)) throw new HyprlandError("hyprctl monitors did not return a list");
  return rows.map((r: Record<string, any>) => ({
    name: String(r.name),
    width: Number(r.width),
    height: Number(r.height),
    scale: Number(r.scale),
    x: Number(r.x),
    y: Number(r.y),
    transform: Number(r.transform),
    workspace: String(r.activeWorkspace?.name ?? ""),
    focused: r.focused === true,
  }));
}

/** The layout point under pixel (px, py) of a `grim -s 1` image of `m`. Throws when the pixel is not in the image. */
export function imageToLayout(m: Monitor, px: number, py: number): Point {
  const { width, height } = logicalSize(m);
  if (!Number.isInteger(px) || !Number.isInteger(py) || px < 0 || py < 0 || px >= width || py >= height) {
    throw new HyprlandError(`pixel ${px},${py} is outside the ${width}x${height} image of ${m.name}`);
  }
  return { x: m.x + px, y: m.y + py };
}

/** The reverse: the image pixel under a layout point, or undefined when the point is on another monitor. */
export function layoutToImage(m: Monitor, at: Point): Point | undefined {
  const { width, height } = logicalSize(m);
  const px = at.x - m.x;
  const py = at.y - m.y;
  return px >= 0 && py >= 0 && px < width && py < height ? { x: px, y: py } : undefined;
}

export function monitorAt(monitors: Monitor[], at: Point): Monitor | undefined {
  return monitors.find((m) => layoutToImage(m, at) !== undefined);
}

/** The pixel size from a PNG or JPEG header, so a screenshot can be checked against the monitor it came from. */
export function imageSize(data: Buffer): Size {
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  if (data.length > 4 && data.readUInt16BE(0) === 0xffd8) {
    let at = 2;
    while (at + 9 < data.length) {
      if (data[at] !== 0xff) break;
      const marker = data[at + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7) };
      }
      at += 2 + data.readUInt16BE(at + 2);
    }
  }
  throw new HyprlandError("grim did not return a PNG or JPEG image");
}

const BUTTONS: Button[] = ["left", "middle", "right"];
const WHEEL: Record<Direction, [dy: number, dx: number]> = { up: [-1, 0], down: [1, 0], left: [0, -1], right: [0, 1] };

export interface Shot {
  monitor: string;
  data: Buffer;
  size: Size;
  ms: number;
}

export interface Hyprland {
  monitors(): Promise<Monitor[]>;
  activeWindow(): Promise<WindowInfo | undefined>;
  cursor(): Promise<Point>;
  /** A JPEG of one monitor, in layout pixels. Refused unless the sandbox workspace is the one showing on that monitor. */
  screenshot(monitor: string): Promise<Shot>;
  /** Moves the pointer to a pixel of `monitor`'s screenshot, and reads the pointer back to check it got there. */
  move(monitor: string, px: number, py: number): Promise<Point>;
  click(button?: Button): Promise<void>;
  scroll(direction: Direction, amount: number): Promise<void>;
  /** Types text into the focused window. A line break is Return and a tab is Tab. */
  type(text: string): Promise<void>;
  /** Presses one plain key such as Return, Tab, Escape or Left. Combinations are not this phase's job. */
  key(name: string): Promise<void>;
  copy(text: string): Promise<void>;
  paste(): Promise<string>;
}

export function hyprland(exec: Exec = realExec, sandbox: string = DEFAULT_SANDBOX): Hyprland {
  const text = async (command: string, args: string[], input?: string): Promise<string> => (await exec(command, args, input)).toString("utf8");
  const json = async <T>(args: string[]): Promise<T> => JSON.parse(await text("hyprctl", ["-j", ...args])) as T;

  const monitors = async (): Promise<Monitor[]> => parseMonitors(await text("hyprctl", ["-j", "monitors"]));

  const activeWindow = async (): Promise<WindowInfo | undefined> => {
    const w = await json<Record<string, any>>(["activewindow"]);
    if (!w || w.class === undefined) return undefined; // hyprctl prints {} when nothing has focus
    return { class: String(w.class), title: String(w.title), at: { x: w.at[0], y: w.at[1] }, size: { width: w.size[0], height: w.size[1] }, workspace: String(w.workspace?.name ?? "") };
  };

  const cursor = async (): Promise<Point> => {
    const m = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/.exec(await text("hyprctl", ["cursorpos"]));
    if (!m) throw new HyprlandError("hyprctl cursorpos gave an answer this client cannot read");
    return { x: Number(m[1]), y: Number(m[2]) };
  };

  /** Throws unless the sandbox workspace is showing on `m`. */
  const requireSandbox = (m: Monitor | undefined, what: string): Monitor => {
    if (!m) throw new NotSandboxError(`${what}: that point is on no monitor`);
    if (m.workspace !== sandbox) throw new NotSandboxError(`${what}: ${m.name} is showing workspace ${m.workspace}, not the sandbox workspace ${sandbox}`);
    return m;
  };

  /** Keyboard input goes to the focused window, so the focused monitor and the focused window must both be in the sandbox. */
  const requireSandboxKeyboard = async (what: string): Promise<void> => {
    const [all, win] = await Promise.all([monitors(), activeWindow()]);
    requireSandbox(all.find((m) => m.focused), what);
    if (!win) throw new NotSandboxError(`${what}: no window has focus on the sandbox workspace`);
    if (win.workspace !== sandbox) throw new NotSandboxError(`${what}: the focused window is on workspace ${win.workspace}, not the sandbox workspace ${sandbox}`);
  };

  /** Pointer input lands where the pointer is, so the monitor under it must be showing the sandbox. */
  const requireSandboxPointer = async (what: string): Promise<void> => {
    requireSandbox(monitorAt(await monitors(), await cursor()), what);
  };

  const moveTo = async (at: Point): Promise<void> => {
    // Hyprland 0.55 and later read the config as Lua, and `movecursor X Y` is a syntax error there.
    const lua = (await text("hyprctl", ["dispatch", `hl.dsp.cursor.move({ x = ${at.x}, y = ${at.y} })`]).catch(() => "")).trim();
    if (lua === "ok") return;
    const legacy = (await text("hyprctl", ["dispatch", "movecursor", String(at.x), String(at.y)])).trim();
    if (legacy !== "ok") throw new HyprlandError(`hyprctl could not move the pointer: ${legacy || lua}`);
  };

  return {
    monitors,
    activeWindow,
    cursor,

    async screenshot(name) {
      const m = requireSandbox((await monitors()).find((x) => x.name === name), "no screenshot");
      const started = performance.now();
      const data = await exec("grim", ["-s", "1", "-o", m.name, "-t", "jpeg", "-q", String(JPEG_QUALITY), "-"]);
      const ms = Math.round(performance.now() - started);
      const size = imageSize(data);
      const want = logicalSize(m);
      // A fractional scale can round the logical size differently. One pixel of slack is fine, more means the maths is wrong.
      if (Math.abs(size.width - want.width) > 1 || Math.abs(size.height - want.height) > 1) {
        throw new HyprlandError(`the screenshot of ${m.name} is ${size.width}x${size.height} but its layout size is ${want.width}x${want.height}, so pixels cannot be mapped to the pointer`);
      }
      return { monitor: m.name, data, size, ms };
    },

    async move(name, px, py) {
      const m = requireSandbox((await monitors()).find((x) => x.name === name), "no pointer move");
      const at = imageToLayout(m, px, py);
      await moveTo(at);
      const got = await cursor();
      if (got.x !== at.x || got.y !== at.y) throw new HyprlandError(`the pointer is at ${got.x},${got.y}, not ${at.x},${at.y}`);
      return got;
    },

    async click(button = "left") {
      if (!BUTTONS.includes(button)) throw new HyprlandError(`${JSON.stringify(button)} is not a mouse button`);
      await requireSandboxPointer("no click");
      await exec("wlrctl", ["pointer", "click", button]);
    },

    async scroll(direction, amount) {
      if (!Object.hasOwn(WHEEL, direction)) throw new HyprlandError(`${JSON.stringify(direction)} is not a scroll direction`);
      if (!Number.isInteger(amount) || amount < 1 || amount > 100) throw new HyprlandError("scroll amount must be a whole number from 1 to 100");
      await requireSandboxPointer("no scroll");
      const [dy, dx] = WHEEL[direction];
      await exec("wlrctl", ["pointer", "scroll", String(dy * amount), String(dx * amount)]);
    },

    async type(value) {
      await requireSandboxKeyboard("no typing");
      // wtype types "\n" as Return and "\t" as Tab by itself (issue #146's rule). A lone "--" keeps text that starts with "-" from being an option.
      await exec("wtype", ["--", value.replace(/\r\n?/g, "\n")]);
    },

    async key(name) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name)) throw new HyprlandError(`${JSON.stringify(name)} is not a plain key name`);
      await requireSandboxKeyboard("no key press");
      await exec("wtype", ["-k", name]);
    },

    async copy(value) {
      await exec("wl-copy", ["--", value]);
    },

    async paste() {
      return text("wl-paste", ["--no-newline"]);
    },
  };
}
