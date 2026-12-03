import { execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { Button, Direction } from "../src/devices/actions.ts";
import type { Point, Rect, Size } from "./backend.ts";
import { checkKeys, checkText, KeyRefused, parseBinds, RELEASE_ARGS, submapName, wtypeArgs, type Bind } from "./hyprland-keys.ts";
import { parsePpm, type Raster } from "./image.ts";

// The Hyprland desktop tools: screenshots, pointer, typing, window reads and the clipboard through grim, hyprctl, wlrctl,
// wtype and wl-clipboard, all as the signed-in user. Nothing here talks to the network, and nothing needs root, ydotool or
// /dev/uinput. Every command goes through one `Exec`, so tests replace the subprocesses.
//
// Coordinates are Hyprland layout (logical) pixels. A screenshot is always taken with `grim -s 1`, so one image pixel is
// one logical pixel and `imageToLayout` is a plain offset by the monitor's own position, which may be negative.
//
// Every input goes through `check` below, so the refusals live in one place (findings.md, finding 9): the sandbox
// workspace must be the one showing on the monitor and no scratchpad may cover it, no top or overlay layer outside the
// owner's allowed list may be up (finding 11), and the monitor must be exactly the one the session started on.

/**
 * Runs a command and resolves with its stdout. Rejects when it exits non-zero or cannot start, or with `signal.reason`
 * when `signal` aborts. `input` goes to the command's standard input and is never put in an error message.
 */
export type Exec = (command: string, args: string[], input?: string, signal?: AbortSignal) => Promise<Buffer>;

/** A command or the desktop gave an answer this client cannot use. The message is for the owner. */
export class HyprlandError extends Error {}

/** The action was not carried out because the sandbox workspace is not the one on screen. */
export class NotSandboxError extends HyprlandError {}

/** The action was not carried out because a panel or menu may be holding the keyboard, or no list of panels was chosen. */
export class LayerError extends HyprlandError {}

/** The monitor the session started on is gone or has changed, so a click would land with the wrong offset. */
export class MonitorChangedError extends HyprlandError {}

/** The focus moved to another window while text was being typed. */
export class KeyboardMovedError extends HyprlandError {}

export const DEFAULT_SANDBOX = "deorbital-sandbox";
const JPEG_QUALITY = 80;
const COMMAND_TIMEOUT_MS = 10_000;
/** Big enough for the raw image of an 8K monitor, which is about 100 MB. */
const MAX_OUTPUT = 512 * 1024 * 1024;
/** Characters sent to `wtype` per call. The keyboard target is checked between calls. */
export const TYPE_CHUNK = 40;
/** `wlrctl pointer scroll` takes 1/8 of a wheel notch per unit (finding 3), so 15 is one step. */
const SCROLL_UNITS_PER_STEP = 15;
/** Wheel steps per `wlrctl` call. The pointer and the desktop are checked between calls. */
const SCROLL_BATCH = 10;
const DOUBLE_CLICK_GAP_MS = 80;
const SCROLL_GAP_MS = 30;

/**
 * wl-copy leaves a background process that serves the clipboard and keeps its stdout and stderr open, so waiting for
 * those to close would wait for the timeout. Its output is ignored and its own exit is what counts. The text goes to
 * its standard input, never to its command line.
 */
const runDetached: Exec = (command, args, input, signal) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"], signal });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, COMMAND_TIMEOUT_MS);
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(signal?.aborted ? signal.reason : new HyprlandError(`${command} failed: ${err.message}`));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.alloc(0));
      else if (signal?.aborted) reject(signal.reason);
      else reject(new HyprlandError(timedOut ? `${command} did not finish in ${COMMAND_TIMEOUT_MS / 1000} seconds` : `${command} failed with exit code ${code}`));
    });
  });

export const realExec: Exec = (command, args, input, signal) =>
  command === "wl-copy"
    ? runDetached(command, args, input, signal)
    : new Promise((resolve, reject) => {
        const child = execFile(command, args, { encoding: "buffer", timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, signal }, (err, stdout, stderr) => {
          if (!err) return resolve(stdout);
          if (signal?.aborted) return reject(signal.reason);
          // A command given text on its input says nothing about that text when it fails: only that it did.
          const said = stderr.toString().trim() || (stdout.length <= 200 ? stdout.toString().trim() : ""); // a killed grim leaves a partial image on stdout
          const why = input !== undefined ? `exit code ${(err as { code?: unknown }).code ?? "unknown"}` : said || err.message;
          reject(new HyprlandError(`${command} failed: ${why}`));
        });
        child.stdin?.on("error", () => {}); // a command that exits before reading its input is reported by its exit code
        child.stdin?.end(input);
      });

export interface Monitor {
  id: number;
  name: string;
  /** The mode in physical pixels, before scale and rotation. */
  width: number;
  height: number;
  scale: number;
  /** Where the monitor's top-left corner sits in layout pixels. May be negative. */
  x: number;
  y: number;
  /** Hyprland's wl_output transform: 0 normal, 1 90 degrees, 2 180, 3 270, 4 to 7 the flipped ones. */
  transform: number;
  /** The workspace showing on this monitor. */
  workspace: string;
  /** The scratchpad (special workspace) drawn over it, or "" when none is. */
  special: string;
  focused: boolean;
  disabled: boolean;
  /** The monitor shows another monitor's picture. */
  mirrored: boolean;
}

/** A window, from `hyprctl -j clients` or `activewindow`. Positions are layout pixels. */
export interface Client {
  /** Hyprland's address, as "0x…". It stays the same while the title changes. */
  address: string;
  class: string;
  title: string;
  initialClass: string;
  initialTitle: string;
  pid: number;
  at: Point;
  size: Size;
  workspace: string;
  /** The id of the monitor the window is on. */
  monitor: number;
  floating: boolean;
  /** A pinned floating window shows on every workspace of its monitor. */
  pinned: boolean;
  fullscreen: number;
  focusHistoryId: number;
  mapped: boolean;
  hidden: boolean;
}

/** A layer-shell surface: a bar, a menu, a launcher, notifications. `level` is 0 background, 1 bottom, 2 top, 3 overlay. */
export interface Layer {
  namespace: string;
  level: number;
  monitor: string;
  at: Point;
  size: Size;
}

/** The size of a monitor in layout pixels: the mode divided by the scale, with width and height swapped for a quarter turn. */
export function logicalSize(m: Pick<Monitor, "width" | "height" | "scale" | "transform">): Size {
  const turned = m.transform % 2 === 1;
  const [w, h] = turned ? [m.height, m.width] : [m.width, m.height];
  return { width: Math.round(w / m.scale), height: Math.round(h / m.scale) };
}

const num = (v: unknown, what: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new HyprlandError(`hyprctl gave ${what} as something this client cannot read`);
  return v;
};

function list(json: string, what: string): Record<string, any>[] {
  let rows: unknown;
  try {
    rows = JSON.parse(json);
  } catch {
    throw new HyprlandError(`hyprctl ${what} did not return readable JSON`);
  }
  if (!Array.isArray(rows)) throw new HyprlandError(`hyprctl ${what} did not return a list`);
  return rows;
}

/** The scratchpad drawn over a monitor, "" for none. A monitor that does not say is refused: it could have one open. */
function specialOf(r: Record<string, any>): string {
  const w = r.specialWorkspace;
  if (typeof w !== "object" || w === null) throw new HyprlandError(`hyprctl did not say whether a scratchpad is open over ${String(r.name)}`);
  return w.name || Number(w.id) ? String(w.name || w.id) : "";
}

export function parseMonitors(json: string): Monitor[] {
  return list(json, "monitors").map((r) => {
    const mirror = r.mirrorOf;
    return {
      id: Number(r.id ?? -1),
      name: String(r.name),
      width: num(r.width, "a monitor width"),
      height: num(r.height, "a monitor height"),
      scale: num(r.scale, "a monitor scale"),
      x: num(r.x, "a monitor position"),
      y: num(r.y, "a monitor position"),
      transform: num(r.transform, "a monitor rotation"),
      workspace: String(r.activeWorkspace?.name ?? ""),
      special: specialOf(r),
      focused: r.focused === true,
      disabled: r.disabled === true,
      mirrored: typeof mirror === "string" ? !["", "none", "-1"].includes(mirror) : typeof mirror === "number" ? mirror >= 0 : false,
    };
  });
}

/** One window from a `hyprctl -j` answer. Throws when its position or size cannot be read, so a window is never guessed. */
export function parseClient(r: Record<string, any>): Client {
  if (!Array.isArray(r.at) || !Array.isArray(r.size)) throw new HyprlandError("hyprctl gave a window without a position and size");
  return {
    address: String(r.address),
    class: String(r.class ?? ""),
    title: String(r.title ?? ""),
    initialClass: String(r.initialClass ?? ""),
    initialTitle: String(r.initialTitle ?? ""),
    pid: Number(r.pid ?? 0),
    at: { x: num(r.at[0], "a window position"), y: num(r.at[1], "a window position") },
    size: { width: num(r.size[0], "a window size"), height: num(r.size[1], "a window size") },
    workspace: String(r.workspace?.name ?? ""),
    monitor: Number(r.monitor ?? -1),
    floating: r.floating === true,
    pinned: r.pinned === true,
    fullscreen: r.fullscreen === true ? 2 : Number(r.fullscreen ?? 0), // older Hyprland says true for fullscreen
    focusHistoryId: Number(r.focusHistoryID ?? 0),
    mapped: r.mapped !== false,
    hidden: r.hidden === true,
  };
}

export const parseClients = (json: string): Client[] => list(json, "clients").map(parseClient);

/** Reads `hyprctl -j layers`: `{ "<monitor>": { "levels": { "0": [layer, …], … } } }`. */
export function parseLayers(json: string): Layer[] {
  let root: unknown;
  try {
    root = JSON.parse(json);
  } catch {
    throw new HyprlandError("hyprctl layers did not return readable JSON");
  }
  if (typeof root !== "object" || root === null || Array.isArray(root)) throw new HyprlandError("hyprctl layers did not return a list of monitors");
  const out: Layer[] = [];
  for (const [monitor, entry] of Object.entries(root as Record<string, any>)) {
    const levels = entry?.levels;
    if (typeof levels !== "object" || levels === null) throw new HyprlandError("hyprctl layers gave a monitor without its levels");
    for (const [level, layers] of Object.entries(levels as Record<string, any>)) {
      if (!Array.isArray(layers)) throw new HyprlandError("hyprctl layers gave a level that is not a list");
      for (const l of layers) {
        out.push({ namespace: String(l.namespace ?? ""), level: Number(level), monitor, at: { x: num(l.x, "a layer position"), y: num(l.y, "a layer position") }, size: { width: num(l.w, "a layer size"), height: num(l.h, "a layer size") } });
      }
    }
  }
  return out;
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

/** The monitors a session may use: the ones switched on that do not mirror another. */
export const usable = (monitors: Monitor[]): Monitor[] => monitors.filter((m) => !m.disabled && !m.mirrored);

/** Whether `a` is the same monitor as `b` in every way that changes where a pixel lands. */
export function sameGeometry(a: Monitor, b: Monitor): boolean {
  const sa = logicalSize(a);
  const sb = logicalSize(b);
  return a.id === b.id && a.name === b.name && a.x === b.x && a.y === b.y && a.scale === b.scale && a.transform === b.transform && sa.width === sb.width && sa.height === sb.height;
}

/** What changed about a monitor since the session started, in words for the owner. */
function whatChanged(was: Monitor, now: Monitor): string {
  const parts: string[] = [];
  if (was.x !== now.x || was.y !== now.y) parts.push(`moved from ${was.x},${was.y} to ${now.x},${now.y}`);
  if (was.scale !== now.scale) parts.push(`changed scale from ${was.scale} to ${now.scale}`);
  if (was.transform !== now.transform) parts.push(`was rotated or flipped (transform ${was.transform} to ${now.transform})`);
  const a = logicalSize(was);
  const b = logicalSize(now);
  if (a.width !== b.width || a.height !== b.height) parts.push(`changed size from ${a.width}x${a.height} to ${b.width}x${b.height}`);
  return parts.join(" and ") || "changed";
}

/** Why the sandbox workspace is not what `m` shows, in words for the owner, or undefined when it is. */
export function sandboxRefusal(m: Monitor | undefined, sandbox: string): string | undefined {
  if (!m) return "that monitor is not there";
  if (m.disabled) return `${m.name} is switched off`;
  if (m.mirrored) return `${m.name} only mirrors another monitor`;
  if (m.special !== "") return `a scratchpad (${m.special}) is open over ${m.name}, so the sandbox workspace is not what is on screen`;
  if (m.workspace !== sandbox) return `${m.name} is showing workspace ${m.workspace}, not the sandbox workspace ${sandbox}`;
  return undefined;
}

/**
 * The windows drawn on `m` now: mapped, not hidden, with some of their rectangle on `m`, and on a workspace that is showing
 * on some monitor (or a scratchpad that is, or pinned). A window dragged half onto `m` belongs to the monitor that holds
 * its centre, so it is found by where it is and not by which monitor it reports. The workspace is matched by name: a named
 * workspace such as the sandbox has no numeric id in hyprctl's JSON.
 */
export const visibleOn = (m: Monitor, clients: Client[], monitors: Monitor[] = [m]): Client[] =>
  clients.filter(
    (c) =>
      c.mapped &&
      !c.hidden &&
      rectOnMonitor(m, c.at, c.size) !== undefined &&
      (c.pinned || monitors.some((x) => x.workspace === c.workspace || (x.special !== "" && x.special === c.workspace))),
  );

/** `c`'s rectangle in the pixels of `m`'s screenshot, cut to the screenshot. Undefined when none of it is on `m`. */
export function rectOnMonitor(m: Monitor, at: Point, size: Size): Rect | undefined {
  const screen = logicalSize(m);
  const x0 = Math.max(0, at.x - m.x);
  const y0 = Math.max(0, at.y - m.y);
  const x1 = Math.min(screen.width, at.x - m.x + size.width);
  const y1 = Math.min(screen.height, at.y - m.y + size.height);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : undefined;
}

/**
 * The window on top at a layout point among `visible`: a fullscreen window, then floating ones, then tiled ones, and
 * within each the one focused most recently, which Hyprland draws on top.
 */
export function topWindowAt(visible: Client[], at: Point): Client | undefined {
  // 1 is a maximized window, which a floating window is drawn above. 2 and 3 are fullscreen, which is above everything.
  const rank = (c: Client): number => (c.fullscreen >= 2 ? 0 : c.floating ? 1 : 2);
  return visible
    .filter((c) => at.x >= c.at.x && at.y >= c.at.y && at.x < c.at.x + c.size.width && at.y < c.at.y + c.size.height)
    .sort((a, b) => rank(a) - rank(b) || a.focusHistoryId - b.focusHistoryId)[0];
}

/** The layers that may hold the keyboard: top and overlay, and not on the owner's allowed list. */
export const unknownLayers = (layers: Layer[], allowed: readonly string[] | undefined): Layer[] =>
  layers.filter((l) => l.level >= 2 && !(allowed ?? []).includes(l.namespace));

/**
 * A top or overlay panel, allowed or not, that covers `at` and is smaller than the monitor: a bar or a dock, which takes
 * a click for itself. A surface as big as the monitor is a transparent canvas (notifications, widgets) whose input
 * region the compositor does not report, so it is not counted.
 */
export function panelAt(layers: Layer[], m: Monitor, at: Point): Layer | undefined {
  const screen = logicalSize(m);
  return layers.find((l) => l.level >= 2 && l.monitor === m.name && !(l.size.width >= screen.width && l.size.height >= screen.height) && at.x >= l.at.x && at.y >= l.at.y && at.x < l.at.x + l.size.width && at.y < l.at.y + l.size.height);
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

/** What `check` found: the desktop as it was when every refusal was decided. */
export interface Checked {
  monitor: Monitor;
  /** Every monitor, as read in the same look. */
  monitors: Monitor[];
  /** The focused window, for the keyboard and pointer kinds. */
  window?: Client;
  layers: Layer[];
}

/** `move` needs the sandbox showing and no unknown layer. `pointer` adds a focused window on the sandbox. `keyboard` adds the focused monitor. */
export type InputKind = "move" | "pointer" | "keyboard";

export interface Hyprland {
  monitors(): Promise<Monitor[]>;
  clients(): Promise<Client[]>;
  layers(): Promise<Layer[]>;
  binds(): Promise<Bind[]>;
  activeWindow(): Promise<Client | undefined>;
  cursor(): Promise<Point>;
  /**
   * Every refusal an input must pass, without sending anything. Throws `MonitorChangedError`, `NotSandboxError` or
   * `LayerError` with a sentence for the owner. `expect` is the monitor as the session saw it at the start: a monitor
   * that moved, rotated or rescaled since is refused, because its offset would be stale.
   */
  check(kind: InputKind, monitor: string, expect?: Monitor, what?: string): Promise<Checked>;
  /** The monitor as it is now, once it is the one the session started on and shows the sandbox. For reads that are not input. */
  showing(monitor: string, expect?: Monitor, what?: string): Promise<{ monitor: Monitor; monitors: Monitor[] }>;
  /** A JPEG of one monitor, in layout pixels, with nothing painted out. Refused unless the sandbox workspace is the one showing. The Backend never sends this; it uses `grab`. */
  screenshot(monitor: string): Promise<Shot>;
  /** The monitor as raw pixels, in layout pixels, for the Backend to paint over and encode. Refused unless the sandbox is showing, before and after the copy. */
  grab(monitor: string, expect?: Monitor, signal?: AbortSignal): Promise<{ monitor: Monitor; image: Raster; ms: number }>;
  /** Moves the pointer to a pixel of `monitor`'s screenshot, and reads the pointer back to check it got there. */
  move(monitor: string, px: number, py: number, expect?: Monitor, signal?: AbortSignal): Promise<Point>;
  /** Moves to the pixel, reads the pointer back, and clicks there `count` times only while the pointer is still exactly there. */
  click(monitor: string, px: number, py: number, button?: Button, count?: 1 | 2, expect?: Monitor, signal?: AbortSignal): Promise<void>;
  /** Moves to the pixel and scrolls `steps` wheel steps (one notch each), checking the pointer and the desktop between batches. */
  scroll(monitor: string, px: number, py: number, direction: Direction, steps: number, expect?: Monitor, signal?: AbortSignal): Promise<void>;
  /**
   * Types text into the focused window, `TYPE_CHUNK` characters at a time with the keyboard target checked between
   * chunks. The text goes to `wtype` on standard input, never on its command line. A line break is Return and a tab is Tab.
   */
  type(monitor: string, text: string, expect?: Monitor, signal?: AbortSignal): Promise<void>;
  /** Presses `keys` (`ctrl+s`, `Return`) when the key policy and the owner's binds allow it. */
  key(monitor: string, keys: string, expect?: Monitor, signal?: AbortSignal): Promise<void>;
  /** Lets go of every modifier. A stopped `key` may have left one down. Sends no key. */
  releaseModifiers(): Promise<void>;
  copy(text: string): Promise<void>;
  paste(): Promise<string>;
}

export function hyprland(exec: Exec = realExec, sandbox: string = DEFAULT_SANDBOX, allowedLayers?: readonly string[]): Hyprland {
  const run = async (command: string, args: string[], input?: string, signal?: AbortSignal): Promise<Buffer> => {
    signal?.throwIfAborted();
    return exec(command, args, input, signal);
  };
  const text = async (command: string, args: string[], input?: string, signal?: AbortSignal): Promise<string> => (await run(command, args, input, signal)).toString("utf8");

  const monitors = async (): Promise<Monitor[]> => parseMonitors(await text("hyprctl", ["-j", "monitors"]));
  const clients = async (): Promise<Client[]> => parseClients(await text("hyprctl", ["-j", "clients"]));
  const layers = async (): Promise<Layer[]> => parseLayers(await text("hyprctl", ["-j", "layers"]));

  const binds = async (): Promise<Bind[]> => {
    try {
      return parseBinds(await text("hyprctl", ["-j", "binds"]));
    } catch (err) {
      throw err instanceof KeyRefused ? new HyprlandError(err.message) : err;
    }
  };

  const activeWindow = async (): Promise<Client | undefined> => {
    let w: unknown;
    try {
      w = JSON.parse(await text("hyprctl", ["-j", "activewindow"]));
    } catch (err) {
      if (err instanceof SyntaxError) throw new HyprlandError("hyprctl activewindow did not return readable JSON");
      throw err;
    }
    if (typeof w !== "object" || w === null || (w as Record<string, unknown>).class === undefined) return undefined; // hyprctl prints {} when nothing has focus
    return parseClient(w as Record<string, any>);
  };

  const cursor = async (): Promise<Point> => {
    const m = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/.exec(await text("hyprctl", ["cursorpos"]));
    if (!m) throw new HyprlandError("hyprctl cursorpos gave an answer this client cannot read");
    return { x: Number(m[1]), y: Number(m[2]) };
  };

  /** Throws unless the sandbox workspace is showing on `m`, with no scratchpad over it. */
  const requireSandbox = (m: Monitor | undefined, what: string): Monitor => {
    const why = sandboxRefusal(m, sandbox);
    if (why) throw new NotSandboxError(`${what}: ${why}`);
    return m!;
  };

  /** Throws unless the monitor is the one the session started on, in the same place, size, scale and rotation. */
  const requireSame = (m: Monitor | undefined, expect: Monitor | undefined, what: string): void => {
    if (!expect) return;
    if (!m) throw new MonitorChangedError(`${what}: the monitor ${expect.name} is gone, so a click would land in the wrong place. Run the client again.`);
    if (!sameGeometry(m, expect)) throw new MonitorChangedError(`${what}: the monitor ${m.name} ${whatChanged(expect, m)}, so a click would land in the wrong place. Run the client again.`);
  };

  const check = async (kind: InputKind, name: string, expect?: Monitor, said?: string): Promise<Checked> => {
    const what = said ?? (kind === "keyboard" ? "no typing" : kind === "pointer" ? "no click" : "no pointer move");
    // finding 11: without the owner's list of panels that never take the keyboard, no layer can be told from one that does.
    if (allowedLayers === undefined) throw new LayerError(`${what}: the panels that never take the keyboard have not been chosen yet, so any open menu could be holding it`);
    const [all, up, win] = await Promise.all([monitors(), layers(), kind === "move" ? Promise.resolve(undefined) : activeWindow()]);
    const found = all.find((m) => m.name === name);
    requireSame(found, expect, what);
    const m = requireSandbox(found, what);
    const unknown = unknownLayers(up, allowedLayers);
    if (unknown.length > 0) {
      const names = [...new Set(unknown.map((l) => l.namespace || "(unnamed)"))].join(", ");
      throw new LayerError(`${what}: ${names} is open on a top or overlay layer and may be holding the keyboard, and Hyprland would then keep sending keys to the window it had before`);
    }
    if (kind === "keyboard" && !all.find((x) => x.focused && x.name === m.name)) {
      throw new NotSandboxError(`${what}: the keyboard is on a different monitor than the sandbox monitor ${m.name}`);
    }
    if (kind !== "move") {
      if (!win) throw new NotSandboxError(`${what}: no window has focus on the sandbox workspace`);
      if (win.workspace !== sandbox) throw new NotSandboxError(`${what}: the focused window is on workspace ${win.workspace}, not the sandbox workspace ${sandbox}`);
    }
    return { monitor: m, monitors: all, window: win, layers: up };
  };

  /**
   * Runs a dispatcher. Hyprland 0.55 and later read the config as Lua and take a Lua expression, where the old
   * `movecursor X Y` is a syntax error. Older ones only know the old form, which is sent as one argument so that a
   * negative number is not read as a flag. Each answers "ok" when it worked.
   */
  const dispatch = async (lua: string, legacy: string, signal?: AbortSignal): Promise<void> => {
    const first = (await text("hyprctl", ["dispatch", lua], undefined, signal).catch((err) => (signal?.aborted ? Promise.reject(err) : ""))).trim();
    if (first === "ok") return;
    const second = (await text("hyprctl", ["dispatch", legacy], undefined, signal)).trim();
    if (second !== "ok") throw new HyprlandError(`hyprctl could not move the pointer: ${second || first}`);
  };

  const moveTo = async (at: Point, signal?: AbortSignal): Promise<void> => {
    if (!Number.isInteger(at.x) || !Number.isInteger(at.y)) throw new HyprlandError("the pointer can only go to a whole-number point");
    await dispatch(`hl.dsp.cursor.move({ x = ${at.x}, y = ${at.y} })`, `movecursor ${at.x} ${at.y}`, signal);
    const got = await cursor();
    if (got.x !== at.x || got.y !== at.y) throw new HyprlandError(`the pointer is at ${got.x},${got.y}, not ${at.x},${at.y}`);
  };

  /** The last look before a click or a scroll step: the desktop still allows it and the pointer is exactly where it was put. */
  const beforePointerInput = async (name: string, at: Point, expect: Monitor | undefined, what: string): Promise<void> => {
    const [checked, now] = await Promise.all([check("pointer", name, expect, what), cursor()]);
    if (now.x !== at.x || now.y !== at.y) throw new HyprlandError(`${what}: the pointer moved from ${at.x},${at.y} to ${now.x},${now.y} since it was put there, so nothing was sent`);
    const panel = panelAt(checked.layers, checked.monitor, at);
    if (panel) throw new HyprlandError(`${what}: that point is on a panel (${panel.namespace || "unnamed"}), not on a window`);
  };

  return {
    monitors,
    clients,
    layers,
    binds,
    activeWindow,
    cursor,
    check,

    async showing(name, expect, what = "no read") {
      const all = await monitors();
      const found = all.find((m) => m.name === name);
      requireSame(found, expect, what);
      return { monitor: requireSandbox(found, what), monitors: all };
    },

    async screenshot(name) {
      const m = requireSandbox((await monitors()).find((x) => x.name === name), "no screenshot");
      const started = performance.now();
      const data = await run("grim", ["-s", "1", "-o", m.name, "-t", "jpeg", "-q", String(JPEG_QUALITY), "-"]);
      const ms = Math.round(performance.now() - started);
      const size = imageSize(data);
      const want = logicalSize(m);
      // A fractional scale can round the logical size differently. One pixel of slack is fine, more means the maths is wrong.
      if (Math.abs(size.width - want.width) > 1 || Math.abs(size.height - want.height) > 1) {
        throw new HyprlandError(`the screenshot of ${m.name} is ${size.width}x${size.height} but its layout size is ${want.width}x${want.height}, so pixels cannot be mapped to the pointer`);
      }
      return { monitor: m.name, data, size, ms };
    },

    async grab(name, expect, signal) {
      const before = (await monitors()).find((x) => x.name === name);
      requireSame(before, expect, "no screenshot");
      const m = requireSandbox(before, "no screenshot");
      const started = performance.now();
      const data = await run("grim", ["-s", "1", "-o", m.name, "-t", "ppm", "-"], undefined, signal);
      const ms = Math.round(performance.now() - started);
      const image = parsePpm(data);
      const want = logicalSize(m);
      if (Math.abs(image.width - want.width) > 1 || Math.abs(image.height - want.height) > 1) {
        throw new HyprlandError(`the screenshot of ${m.name} is ${image.width}x${image.height} but its layout size is ${want.width}x${want.height}, so pixels cannot be mapped to the pointer`);
      }
      // The sandbox may have been switched away while grim was copying. The copy is then of the wrong workspace.
      const after = (await monitors()).find((x) => x.name === name);
      requireSame(after, expect ?? m, "no screenshot");
      requireSandbox(after, "no screenshot");
      return { monitor: m, image, ms };
    },

    async move(name, px, py, expect, signal) {
      const { monitor } = await check("move", name, expect);
      const at = imageToLayout(monitor, px, py);
      await moveTo(at, signal);
      return at;
    },

    async click(name, px, py, button = "left", count = 1, expect, signal) {
      if (!BUTTONS.includes(button)) throw new HyprlandError(`${JSON.stringify(button)} is not a mouse button`);
      if (count !== 1 && count !== 2) throw new HyprlandError("a click is one or two presses");
      const { monitor, layers: up } = await check("pointer", name, expect, "no click");
      const at = imageToLayout(monitor, px, py);
      const panel = panelAt(up, monitor, at);
      if (panel) throw new HyprlandError(`no click: that point is on a panel (${panel.namespace || "unnamed"}), not on a window`);
      await moveTo(at, signal);
      for (let press = 0; press < count; press++) {
        if (press > 0) await sleep(DOUBLE_CLICK_GAP_MS, undefined, { signal });
        await beforePointerInput(name, at, expect, "no click");
        await run("wlrctl", ["pointer", "click", button], undefined, signal);
      }
    },

    async scroll(name, px, py, direction, steps, expect, signal) {
      if (!Object.hasOwn(WHEEL, direction)) throw new HyprlandError(`${JSON.stringify(direction)} is not a scroll direction`);
      if (!Number.isInteger(steps) || steps < 1 || steps > 50) throw new HyprlandError("scroll amount must be a whole number from 1 to 50");
      const { monitor, layers: up } = await check("pointer", name, expect, "no scroll");
      const at = imageToLayout(monitor, px, py);
      const panel = panelAt(up, monitor, at);
      if (panel) throw new HyprlandError(`no scroll: that point is on a panel (${panel.namespace || "unnamed"}), not on a window`);
      await moveTo(at, signal);
      const [dy, dx] = WHEEL[direction];
      for (let left = steps; left > 0; left -= SCROLL_BATCH) {
        if (left < steps) await sleep(SCROLL_GAP_MS, undefined, { signal });
        const now = Math.min(SCROLL_BATCH, left) * SCROLL_UNITS_PER_STEP;
        await beforePointerInput(name, at, expect, "no scroll");
        await run("wlrctl", ["pointer", "scroll", String(dy * now), String(dx * now)], undefined, signal);
      }
    },

    async type(name, value, expect, signal) {
      const all = [...value.replace(/\r\n?/g, "\n")];
      if (all.length === 0) return;
      // The whole text is checked against the owner's binds before any of it is typed, so a bound character late in a long
      // text cannot leave the first part typed into the field. Each chunk is checked again, since binds and submaps change.
      const [firstBinds, firstSubmap] = await Promise.all([binds(), text("hyprctl", ["submap"])]);
      try {
        checkText(all.join(""), firstBinds, submapName(firstSubmap));
      } catch (err) {
        throw err instanceof KeyRefused ? new HyprlandError(`no typing: ${err.message}`) : err;
      }
      let start: Client | undefined;
      for (let from = 0; from < all.length; from += TYPE_CHUNK) {
        const chunk = all.slice(from, from + TYPE_CHUNK).join("");
        // Before every chunk: the desktop still allows typing, the same window has the keyboard, and none of the characters
        // is a key the owner has bound in the submap Hyprland is in now.
        const [checked, owned, submap] = await Promise.all([check("keyboard", name, expect), binds(), text("hyprctl", ["submap"])]);
        start ??= checked.window!;
        if (checked.window!.address !== start.address) throw new KeyboardMovedError("the keyboard moved to another window during the action, so the rest was not typed");
        try {
          checkText(chunk, owned, submapName(submap));
        } catch (err) {
          throw err instanceof KeyRefused ? new HyprlandError(`no typing: ${err.message}`) : err;
        }
        // The text goes to wtype on standard input. A lone "-" is wtype's name for it. Nothing typed is ever an argument.
        await run("wtype", ["-"], chunk, signal);
      }
    },

    async key(name, keys, expect, signal) {
      const [owned, submap] = await Promise.all([binds(), text("hyprctl", ["submap"]), check("keyboard", name, expect, "no key press")]);
      let pressed;
      try {
        pressed = checkKeys(keys, owned, submapName(submap));
      } catch (err) {
        throw err instanceof KeyRefused ? new HyprlandError(`no key press: ${err.message}`) : err;
      }
      try {
        await run("wtype", wtypeArgs(pressed), undefined, signal);
      } catch (err) {
        // A wtype that failed or was killed with a modifier down leaves it down (finding 13). Let go before the error goes on.
        if (pressed.modifiers.length > 0) await run("wtype", RELEASE_ARGS).catch(() => {});
        throw err;
      }
    },

    async releaseModifiers() {
      // Sends no key: a new virtual keyboard that says every modifier is up. It is not guarded, so it also works after a refusal.
      await run("wtype", RELEASE_ARGS);
    },

    async copy(value) {
      await run("wl-copy", [], value);
    },

    async paste() {
      return text("wl-paste", ["--no-newline"]);
    },
  };
}
