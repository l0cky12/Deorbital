import { HyprlandError, logicalSize, type Exec } from "../hyprland.ts";

// A desktop that answers like hyprctl, grim, wlrctl, wtype and wl-clipboard and records every call, for the Hyprland
// tests. It is deliberately not kind: a command the real tool would reject throws, a dispatcher the desktop does not
// know fails the way Hyprland does, and `hook` lets a test change the desktop in the middle of an action.

export const SANDBOX = "deorbital-sandbox";

export interface FMonitor {
  name: string;
  width: number;
  height: number;
  scale?: number;
  x: number;
  y: number;
  transform?: number;
  workspace: { id: number; name: string };
  special?: string;
  focused?: boolean;
  disabled?: boolean;
  mirrorOf?: string;
}

export interface FClient {
  address: string;
  class: string;
  title: string;
  /** What the window was called when it opened. Defaults to its title. */
  initialTitle?: string;
  initialClass?: string;
  at: [number, number];
  size: [number, number];
  workspace: { id: number; name: string };
  /** The monitor's name. */
  monitor: string;
  floating?: boolean;
  pinned?: boolean;
  mapped?: boolean;
  hidden?: boolean;
  fullscreen?: number;
  focusHistoryID?: number;
  pid?: number;
}

export interface FLayer {
  monitor: string;
  level: 0 | 1 | 2 | 3;
  namespace: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FBind {
  modmask: number;
  key: string;
  keycode?: number;
  catch_all?: boolean;
  mouse?: boolean;
  submap?: string;
  submap_universal?: boolean;
}

export interface Call {
  command: string;
  args: string[];
  input?: string;
}

export interface Desk {
  monitors: FMonitor[];
  clients: FClient[];
  layers: FLayer[];
  binds: FBind[];
  submap: string;
  /** The focused window's address, or undefined for none. */
  active: string | undefined;
  cursor: { x: number; y: number };
  /** Which dispatcher form Hyprland understands. "never" answers ok to both and moves nothing. */
  dispatcher: "lua" | "legacy" | "never";
  /** Overrides the size grim answers with, to test a wrong guess about the scale. */
  grimSize?: { width: number; height: number };
  /** Fails every call whose command and arguments start with the key: `{ "hyprctl -j layers": "no socket" }`. */
  fail: Record<string, string>;
  /** Called before each call is answered, with the call number, so a test can change the desktop mid-action. */
  hook?: (call: Call, index: number, desk: Desk) => void;
  clipboard: string;
}

/** Hyprland's JSON for a workspace: a named one has no numeric id there, as seen on a real desktop. */
const workspaceJson = (w: { id: number; name: string }): { id?: number; name: string } => (w.name === String(w.id) ? { id: w.id, name: w.name } : { name: w.name });

const ppm = (width: number, height: number): Buffer => {
  const body = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) body.set([200, 100, 50], i * 3);
  return Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), body]);
};

export function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0)]);
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0, 0x00, 0x11, 0x08]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

/** One monitor with sensible defaults. */
export const monitor = (over: Partial<FMonitor> & { name: string }): FMonitor => ({
  width: 1920,
  height: 1080,
  scale: 1,
  x: 0,
  y: 0,
  transform: 0,
  workspace: { id: 1, name: SANDBOX },
  focused: false,
  ...over,
});

/** One window with sensible defaults, on the sandbox workspace of the first monitor. */
export const client = (over: Partial<FClient> & { address: string }): FClient => ({
  class: "app",
  title: "a window",
  at: [0, 0],
  size: [100, 100],
  workspace: { id: 1, name: SANDBOX },
  monitor: "M1",
  ...over,
});

export function fakeDesktop(over: Partial<Desk> = {}): { exec: Exec; calls: Call[]; desk: Desk } {
  const desk: Desk = {
    monitors: [monitor({ name: "M1", focused: true })],
    clients: [],
    layers: [],
    binds: [],
    submap: "default",
    active: undefined,
    cursor: { x: 0, y: 0 },
    dispatcher: "lua",
    fail: {},
    clipboard: "",
    ...over,
  };
  const calls: Call[] = [];
  const id = (name: string): number => desk.monitors.findIndex((m) => m.name === name);

  const exec: Exec = async (command, args, input, signal) => {
    signal?.throwIfAborted();
    const call: Call = { command, args, input };
    calls.push(call);
    desk.hook?.(call, calls.length - 1, desk);
    if (call.command === "wtype" && signal?.aborted && call.args[0] !== "-m") throw signal.reason; // execFile rejects with the reason when its signal aborts
    const out = (s: string | Buffer): Buffer => (typeof s === "string" ? Buffer.from(s) : s);
    const key = args.join(" ");
    const failing = Object.keys(desk.fail).find((k) => `${command} ${key}`.startsWith(k));
    if (failing) throw new HyprlandError(`${command} failed: ${desk.fail[failing]}`);

    if (command === "hyprctl") {
      if (key === "-j monitors") {
        return out(
          JSON.stringify(
            desk.monitors
              .filter((m) => !m.disabled)
              .map((m) => ({
                id: id(m.name),
                name: m.name,
                width: m.width,
                height: m.height,
                scale: m.scale ?? 1,
                x: m.x,
                y: m.y,
                transform: m.transform ?? 0,
                activeWorkspace: workspaceJson(m.workspace),
                specialWorkspace: m.special ? { id: -98, name: m.special } : { address: "", type: "", name: "" },
                focused: m.focused === true,
                disabled: false,
                mirrorOf: m.mirrorOf ?? "none",
              })),
          ),
        );
      }
      if (key === "-j clients" || key === "-j activewindow") {
        const row = (c: FClient) => ({
          address: c.address,
          mapped: c.mapped ?? true,
          hidden: c.hidden ?? false,
          at: c.at,
          size: c.size,
          workspace: workspaceJson(c.workspace),
          floating: c.floating ?? false,
          monitor: id(c.monitor),
          class: c.class,
          title: c.title,
          initialClass: c.initialClass ?? c.class,
          initialTitle: c.initialTitle ?? c.title,
          pid: c.pid ?? 0,
          pinned: c.pinned ?? false,
          fullscreen: c.fullscreen ?? 0,
          focusHistoryID: c.focusHistoryID ?? 0,
        });
        if (key === "-j clients") return out(JSON.stringify(desk.clients.map(row)));
        const a = desk.clients.find((c) => c.address === desk.active);
        return out(a ? JSON.stringify(row(a)) : "{}");
      }
      if (key === "-j layers") {
        const root: Record<string, { levels: Record<string, unknown[]> }> = {};
        for (const m of desk.monitors) root[m.name] = { levels: { "0": [], "1": [], "2": [], "3": [] } };
        for (const l of desk.layers.filter((x) => root[x.monitor])) root[l.monitor]!.levels[String(l.level)]!.push({ address: "0x1", x: l.x, y: l.y, w: l.w, h: l.h, alpha: 1, namespace: l.namespace, pid: 1 });
        return out(JSON.stringify(root));
      }
      if (key === "-j binds") {
        return out(JSON.stringify(desk.binds.map((b) => ({ locked: false, mouse: b.mouse ?? false, release: false, repeat: false, modmask: b.modmask, submap: b.submap ?? "", submap_universal: String(b.submap_universal ?? false), key: b.key, keycode: b.keycode ?? 0, catch_all: b.catch_all ?? false, dispatcher: "x", arg: "secret-argument" }))));
      }
      if (key === "submap") return out(`${desk.submap}\n`);
      if (key === "cursorpos") return out(`${desk.cursor.x}, ${desk.cursor.y}`);
      if (args[0] === "dispatch") {
        const lua = /^hl\.dsp\.cursor\.move\(\{ x = (-?\d+), y = (-?\d+) \}\)$/.exec(args[1] ?? "");
        const legacy = /^movecursor (-?\d+) (-?\d+)$/.exec(args[1] ?? "");
        if (desk.dispatcher === "never") return out("ok");
        if (lua && desk.dispatcher === "lua") desk.cursor = { x: Number(lua[1]), y: Number(lua[2]) };
        else if (legacy && desk.dispatcher === "legacy") desk.cursor = { x: Number(legacy[1]), y: Number(legacy[2]) };
        else if (desk.dispatcher === "legacy") return out("Invalid dispatcher"); // the old Hyprland says this and exits 0
        else throw new HyprlandError("hyprctl failed: syntax error");
        return out("ok");
      }
      throw new HyprlandError(`hyprctl failed: unknown request ${key}`);
    }
    if (command === "grim") {
      const o = args[args.indexOf("-o") + 1]!;
      const m = desk.monitors.find((x) => x.name === o);
      if (!m) throw new HyprlandError("grim failed: no such output");
      // Without `-s 1` grim draws at the output's physical size, as the real one does at any scale but 1.
      const scaled = args.join(" ").includes("-s 1");
      const size = desk.grimSize ?? (scaled ? logicalSize({ width: m.width, height: m.height, scale: m.scale ?? 1, transform: m.transform ?? 0 }) : { width: m.width, height: m.height });
      return args.includes("ppm") ? ppm(size.width, size.height) : jpeg(size.width, size.height);
    }
    if (command === "wl-paste") return out(desk.clipboard);
    if (command === "wl-copy") {
      desk.clipboard = input ?? "";
      return out("");
    }
    return out(""); // wlrctl, wtype
  };
  return { exec, calls, desk };
}

export const toolsUsed = (calls: Call[]): string[] => [...new Set(calls.map((c) => c.command))].sort();
export const inputCalls = (calls: Call[]): Call[] => calls.filter((c) => c.command === "wlrctl" || c.command === "wtype");
