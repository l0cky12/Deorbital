import { readFileSync } from "node:fs";
import type { WindowInfo } from "../src/devices/actions.ts";
import { connect as connectSocket, type Socket } from "node:net";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { STOP_KEY_NAME, type Rect, type WindowId } from "./backend.ts";

// Just enough of the X11 core protocol (and the SHAPE, XTEST and XKB extensions) for the client's own needs: the screen
// size, a global stop hotkey, a banner that says the laptop is under remote control, which window sits where on screen,
// and typing that stops the moment the keyboard moves. Other input and screenshots go through xdotool and ImageMagick
// instead. Little-endian throughout.

const POINTER_ROOT = 1;
const XA_WM_NAME = 39;
const XA_WM_CLASS = 67;
const VIEWABLE = 2;
const PROPERTY_WORDS = 1024;
const KEY_PRESS = 2;
const KEY_RELEASE = 3;
const EXPOSE = 12;
const BAD_ACCESS = 10;
const XK_ESCAPE = 0xff1b;
const XK_SHIFT_L = 0xffe1;
const XKB_USE_CORE_KBD = 0x100;
/** How long a spare keycode keeps the last character bound to it, so a slow program still reads that character. */
const UNBIND_AFTER_MS = 50;
const SHIFT = 0x1;
const LOCK = 0x2;
const CONTROL = 0x4;
const MOD1 = 0x8; // Alt on every common layout
const MOD2 = 0x10; // Num Lock on every common layout
const STOP_MODIFIERS = CONTROL | MOD1 | SHIFT;

/** The X server refused something or the display cannot be used. The message is for the owner. */
export class X11Error extends Error {}

type Pending = { resolve(reply: Buffer): void; reject(err: Error): void };

const pad4 = (n: number): number => (4 - (n % 4)) % 4;

function request(opcode: number, data: number, body: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt8(opcode, 0);
  head.writeUInt8(data, 1);
  const padded = Buffer.concat([body, Buffer.alloc(pad4(body.length))]);
  head.writeUInt16LE((4 + padded.length) / 4, 2);
  return Buffer.concat([head, padded]);
}

const u32s = (...values: number[]): Buffer => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4));
  return b;
};

/** `:N` or `:N.S` (also `unix:N`), the forms a local X server uses. */
export function parseDisplay(display: string | undefined): { number: number; screen: number } {
  const m = /^(?:unix)?:(\d+)(?:\.(\d+))?$/.exec(display ?? "");
  if (!m) throw new X11Error(display ? `DISPLAY is ${display}, which is not a local X display (such as :0)` : "DISPLAY is not set, so there is no X display to control");
  return { number: Number(m[1]), screen: Number(m[2] ?? 0) };
}

/** The MIT-MAGIC-COOKIE-1 for a local display from the Xauthority file, or none when there is no file or entry. */
function cookieFor(displayNumber: number, path: string): { name: string; data: Buffer } {
  let file: Buffer;
  try {
    file = readFileSync(path);
  } catch {
    return { name: "", data: Buffer.alloc(0) };
  }
  const host = hostname();
  let at = 0;
  const field = (): Buffer => {
    const n = file.readUInt16BE(at);
    const b = file.subarray(at + 2, at + 2 + n);
    at += 2 + n;
    return b;
  };
  try {
    while (at + 2 <= file.length) {
      const family = file.readUInt16BE(at);
      at += 2;
      const [address, number, name, data] = [field(), field(), field(), field()];
      const local = family === 0xffff || (family === 256 && address.toString() === host);
      if (local && (number.length === 0 || number.toString() === String(displayNumber)) && name.toString() === "MIT-MAGIC-COOKIE-1") return { name: name.toString(), data };
    }
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    throw new X11Error(`the Xauthority file ${path} is cut short. Sign out of the desktop and in again, or set XAUTHORITY to the right file`);
  }
  return { name: "", data: Buffer.alloc(0) };
}

export type X11 = Awaited<ReturnType<typeof connectX11>>;

/** Opens a connection to the local X display that `env.DISPLAY` names, with the cookie from `env.XAUTHORITY`. */
export async function connectX11(env: NodeJS.ProcessEnv) {
  const { number, screen: screenIndex } = parseDisplay(env.DISPLAY);
  const socket: Socket = connectSocket(`/tmp/.X11-unix/X${number}`);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", (err) => reject(new X11Error(`cannot reach the X display :${number}: ${err.message}`)));
  });

  const auth = cookieFor(number, env.XAUTHORITY || join(homedir(), ".Xauthority"));
  const setup = Buffer.alloc(12);
  setup.write("l", 0);
  setup.writeUInt16LE(11, 2);
  setup.writeUInt16LE(auth.name.length, 6);
  setup.writeUInt16LE(auth.data.length, 8);
  socket.write(Buffer.concat([setup, Buffer.from(auth.name), Buffer.alloc(pad4(auth.name.length)), auth.data, Buffer.alloc(pad4(auth.data.length))]));

  let buffered = Buffer.alloc(0);
  const reply = await new Promise<Buffer>((resolve, reject) => {
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 8) return;
      const total = 8 + buffered.readUInt16LE(6) * 4;
      if (buffered.length < total) return;
      socket.off("data", onData);
      const whole = buffered.subarray(0, total);
      buffered = buffered.subarray(total);
      if (whole[0] === 1) resolve(whole);
      else reject(new X11Error(`the X display :${number} refused the connection: ${whole.subarray(8, 8 + whole[1]!).toString() || "authorization needed"}`));
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });

  const idBase = reply.readUInt32LE(12);
  const idMask = reply.readUInt32LE(16);
  const vendorLength = reply.readUInt16LE(24);
  const screenCount = reply[28]!;
  const formatCount = reply[29]!;
  const minKeycode = reply[34]!;
  const maxKeycode = reply[35]!;
  if (screenIndex >= screenCount) throw new X11Error(`the X display :${number} has no screen ${screenIndex}`);
  let at = 40 + vendorLength + pad4(vendorLength) + formatCount * 8;
  for (let i = 0; i < screenIndex; i++) {
    let depths = reply[at + 39]!;
    at += 40;
    while (depths-- > 0) at += 8 + reply.readUInt16LE(at + 2) * 24;
  }
  const root = reply.readUInt32LE(at) as WindowId;
  const screen = { width: reply.readUInt16LE(at + 20), height: reply.readUInt16LE(at + 22) };

  let seq = 0;
  let nextId = 0;
  const pending = new Map<number, Pending>();
  /** Errors for requests that expect no reply, by sequence number, until `sync` reads them. */
  const errors = new Map<number, number>();
  const keyListeners = new Set<(keycode: number, state: number) => void>();
  const exposeListeners = new Set<(window: number) => void>();
  let closed = false;

  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 32) {
      const kind = buffered[0]!;
      const length = kind === 1 ? 32 + buffered.readUInt32LE(4) * 4 : 32;
      if (buffered.length < length) return;
      const message = buffered.subarray(0, length);
      buffered = buffered.subarray(length);
      const sequence = message.readUInt16LE(2);
      if (kind === 0) {
        const waiting = pending.get(sequence);
        pending.delete(sequence);
        if (waiting) waiting.reject(new X11Error(`X error ${message[1]} on request ${message[10]}`));
        else errors.set(sequence, message[1]!);
      } else if (kind === 1) {
        pending.get(sequence)?.resolve(message);
        pending.delete(sequence);
      } else if ((kind & 0x7f) === KEY_PRESS) {
        for (const l of keyListeners) l(message[1]!, message.readUInt16LE(28));
      } else if ((kind & 0x7f) === EXPOSE) {
        for (const l of exposeListeners) l(message.readUInt32LE(4));
      }
    }
  });
  const lost = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  void lost.then(() => {
    closed = true;
    for (const p of pending.values()) p.reject(new X11Error("the X display closed the connection"));
    pending.clear();
  });
  socket.on("error", () => {}); // "close" follows and says the rest

  /** Sends a request and returns its sequence number. */
  const send = (opcode: number, data: number, body: Buffer): number => {
    if (closed) throw new X11Error("the X display closed the connection");
    socket.write(request(opcode, data, body));
    seq = (seq + 1) & 0xffff;
    return seq;
  };
  const ask = (opcode: number, data: number, body: Buffer): Promise<Buffer> => {
    const n = send(opcode, data, body);
    return new Promise((resolve, reject) => pending.set(n, { resolve, reject }));
  };
  const newId = (): number => idBase | (nextId++ & idMask);

  /** Waits for the server to handle everything sent so far, and returns the errors those requests caused. */
  async function sync(): Promise<Map<number, number>> {
    await ask(43, 0, Buffer.alloc(0)); // GetInputFocus
    const found = new Map(errors);
    errors.clear();
    return found;
  }

  /** The keysyms on each keycode, in the core protocol's columns: group 1 plain and with Shift, then group 2 the same. */
  async function keyboardMapping(): Promise<{ perKeycode: number; symbols(keycode: number): number[] }> {
    const body = Buffer.alloc(4);
    body.writeUInt8(minKeycode, 0);
    body.writeUInt8(maxKeycode - minKeycode + 1, 1);
    const r = await ask(101, 0, body); // GetKeyboardMapping
    const perKeycode = r[1]!;
    return {
      perKeycode,
      symbols: (keycode) => Array.from({ length: perKeycode }, (_, j) => r.readUInt32LE(32 + ((keycode - minKeycode) * perKeycode + j) * 4)),
    };
  }

  async function keycodeOf(keysym: number): Promise<number> {
    const map = await keyboardMapping();
    for (let code = minKeycode; code <= maxKeycode; code++) if (map.symbols(code).includes(keysym)) return code;
    throw new X11Error("this keyboard has no Escape key");
  }

  let xtest: Promise<number> | undefined;
  /** The XTEST extension's opcode, which sends input as if from the keyboard and mouse. */
  function xtestOpcode(): Promise<number> {
    xtest ??= ask(98, 0, Buffer.concat([Buffer.from([5, 0, 0, 0]), Buffer.from("XTEST")])).then((r) => { // QueryExtension
      if (r[8] !== 1) throw new X11Error("the X display has no XTEST extension, which xdotool needs too");
      return r[9]!;
    });
    return xtest;
  }
  /** Sends one key or button event through XTEST, at the current time, on the core devices. */
  function fakeInput(opcode: number, type: number, detail: number): void {
    const body = Buffer.alloc(32);
    body.writeUInt8(type, 0);
    body.writeUInt8(detail, 1);
    send(opcode, 2, body); // FakeInput
  }

  let xkb: Promise<number | undefined> | undefined;
  /** The keyboard layout group in use, 0 for the first, or 0 on a display without the XKB extension. */
  async function keyboardGroup(): Promise<number> {
    xkb ??= (async () => {
      const r = await ask(98, 0, Buffer.concat([Buffer.from([9, 0, 0, 0]), Buffer.from("XKEYBOARD")])); // QueryExtension
      if (r[8] !== 1) return undefined;
      const supported = (await ask(r[9]!, 0, Buffer.from([1, 0, 0, 0])))[1] === 1; // UseExtension, version 1.0
      return supported ? r[9]! : undefined;
    })();
    const opcode = await xkb;
    if (opcode === undefined) return 0;
    const body = Buffer.alloc(4);
    body.writeUInt16LE(XKB_USE_CORE_KBD, 0);
    return (await ask(opcode, 4, body))[12]!; // GetState: the effective group
  }

  /** Puts `keysym` on every column of `keycode`, or takes everything off it with 0. */
  function bindKeycode(keycode: number, keysym: number, perKeycode: number): void {
    const body = Buffer.alloc(4);
    body.writeUInt8(keycode, 0);
    body.writeUInt8(perKeycode, 1);
    send(100, 1, Buffer.concat([body, u32s(...Array<number>(perKeycode).fill(keysym))])); // ChangeKeyboardMapping
  }

  /** The window that holds `window` directly under the root: the frame a window manager drew around it, if any. */
  async function topLevelOf(window: number): Promise<WindowId> {
    let current = window;
    for (;;) {
      const r = await ask(15, 0, u32s(current)); // QueryTree
      const parent = r.readUInt32LE(12);
      if (parent === root || parent === 0) return current as WindowId;
      current = parent;
    }
  }

  /** Where a top-level window sits on screen, its border included. */
  async function rectOf(window: WindowId): Promise<Rect> {
    const r = await ask(14, 0, u32s(window)); // GetGeometry
    const border = r.readUInt16LE(20);
    return { x: r.readInt16LE(12), y: r.readInt16LE(14), width: r.readUInt16LE(16) + 2 * border, height: r.readUInt16LE(18) + 2 * border };
  }

  const atoms = new Map<string, number>();
  async function atom(name: string): Promise<number> {
    let found = atoms.get(name);
    if (found === undefined) {
      const head = Buffer.alloc(4);
      head.writeUInt16LE(name.length, 0);
      found = (await ask(16, 1, Buffer.concat([head, Buffer.from(name, "latin1")]))).readUInt32LE(8); // InternAtom, only if it exists
      if (found !== 0) atoms.set(name, found); // 0: not interned yet; a window manager started later may add it
    }
    return found;
  }

  async function property(window: number, name: number): Promise<Buffer | undefined> {
    if (name === 0) return undefined;
    const r = await ask(20, 0, u32s(window, name, 0, 0, PROPERTY_WORDS)); // GetProperty, any type
    const format = r[1]!;
    if (format === 0) return undefined;
    return r.subarray(32, 32 + r.readUInt32LE(16) * (format / 8));
  }

  async function children(window: number): Promise<number[]> {
    const r = await ask(15, 0, u32s(window)); // QueryTree: children bottom to top
    return Array.from({ length: r.readUInt16LE(16) }, (_, i) => r.readUInt32LE(32 + i * 4));
  }

  /** The application's own window in a top-level: the one a window manager marked with WM_STATE, or the top-level. */
  async function clientOf(top: WindowId): Promise<number> {
    const wmState = await atom("WM_STATE");
    let level = [top as number];
    for (let depth = 0; depth < 4 && level.length > 0; depth++) {
      for (const w of level) if (await property(w, wmState)) return w;
      level = (await Promise.all(level.map(children))).flat();
    }
    return top;
  }

  async function keyboardTarget(): Promise<WindowId | undefined> {
    const focus = (await ask(43, 0, Buffer.alloc(0))).readUInt32LE(8); // GetInputFocus
    if (focus === 0) return undefined;
    if (focus !== POINTER_ROOT && focus !== root) return topLevelOf(focus);
    const child = (await ask(38, 0, u32s(root))).readUInt32LE(12); // QueryPointer: with no focus set, keys follow the mouse
    return child === 0 ? undefined : (child as WindowId);
  }

  return {
    screen,
    root,

    /**
     * Grabs Ctrl+Alt+Shift+Escape for the whole display, with or without Caps Lock and Num Lock, and calls `onPress`
     * on each press. Throws X11Error when another program already holds that key.
     */
    async grabStopKey(onPress: () => void): Promise<void> {
      const keycode = await keycodeOf(XK_ESCAPE);
      const sent: number[] = [];
      for (const extra of [0, LOCK, MOD2, LOCK | MOD2]) {
        const body = Buffer.alloc(12);
        body.writeUInt32LE(root, 0);
        body.writeUInt16LE(STOP_MODIFIERS | extra, 4);
        body.writeUInt8(keycode, 6);
        body.writeUInt8(1, 7); // pointer mode: asynchronous
        body.writeUInt8(1, 8); // keyboard mode: asynchronous
        sent.push(send(33, 0, body)); // GrabKey, owner-events false
      }
      const failed = await sync();
      if (sent.some((n) => failed.get(n) === BAD_ACCESS)) throw new X11Error(`another program already uses ${STOP_KEY_NAME}, so it cannot be the stop key`);
      keyListeners.add((code, state) => {
        if (code === keycode && (state & STOP_MODIFIERS) === STOP_MODIFIERS) onPress();
      });
    },

    /**
     * Shows a red bar across the top middle of the screen with `text`, above other windows and ignoring the mouse, so
     * clicks reach what is under it. Returns its window id and a function that removes it.
     */
    async showBanner(text: string): Promise<{ window: WindowId; remove(): void }> {
      const window = newId();
      const charWidth = 7; // the "fixed" font is 6 pixels wide; one more leaves room for a wider fallback
      const width = Math.min(screen.width, text.length * charWidth + 24);
      const height = 20;
      const red = 0xb71c1c;
      const white = 0xffffff;
      const create = Buffer.alloc(28 + 12);
      create.writeUInt32LE(window, 0);
      create.writeUInt32LE(root, 4);
      create.writeInt16LE(Math.floor((screen.width - width) / 2), 8);
      create.writeInt16LE(0, 10);
      create.writeUInt16LE(width, 12);
      create.writeUInt16LE(height, 14);
      create.writeUInt16LE(0, 16); // border
      create.writeUInt16LE(1, 18); // InputOutput
      create.writeUInt32LE(0, 20); // visual: CopyFromParent
      create.writeUInt32LE(0x2 | 0x200 | 0x800, 24); // background pixel, override-redirect, event mask
      u32s(red, 1, 0x8000).copy(create, 28); // red, no window manager frame, Exposure
      send(1, 0, create); // CreateWindow, depth CopyFromParent

      const title = Buffer.from("Deorbital remote control");
      const property = Buffer.alloc(20);
      property.writeUInt32LE(window, 0);
      property.writeUInt32LE(39, 4); // WM_NAME
      property.writeUInt32LE(31, 8); // STRING
      property.writeUInt8(8, 12);
      property.writeUInt32LE(title.length, 16);
      send(18, 0, Buffer.concat([property, title])); // ChangeProperty, replace

      const shape = await ask(98, 0, Buffer.concat([Buffer.from([5, 0, 0, 0]), Buffer.from("SHAPE")])); // QueryExtension
      if (shape[8] === 1) {
        const body = Buffer.alloc(12);
        body.writeUInt8(0, 0); // Set
        body.writeUInt8(2, 1); // the input region
        body.writeUInt32LE(window, 4);
        send(shape[9]!, 1, body); // ShapeRectangles with no rectangles: the mouse goes through
      }

      const font = newId();
      const fontName = Buffer.from("fixed");
      const open = Buffer.alloc(8);
      open.writeUInt32LE(font, 0);
      open.writeUInt16LE(fontName.length, 4);
      send(45, 0, Buffer.concat([open, fontName])); // OpenFont
      const gc = newId();
      send(55, 0, u32s(gc, window, 0x4 | 0x8 | 0x4000, white, red, font)); // CreateGC: foreground, background, font

      const draw = (): void => {
        if (closed) return;
        const t = Buffer.from(text, "latin1");
        const body = Buffer.alloc(12);
        body.writeUInt32LE(window, 0);
        body.writeUInt32LE(gc, 4);
        body.writeInt16LE(12, 8);
        body.writeInt16LE(14, 10);
        send(76, t.length, Buffer.concat([body, t])); // ImageText8
      };
      const raise = (): void => {
        if (closed) return;
        const body = Buffer.alloc(8);
        body.writeUInt32LE(window, 0);
        body.writeUInt16LE(0x40, 4); // stack mode
        send(12, 0, Buffer.concat([body, u32s(0)])); // ConfigureWindow: Above
      };
      const onExpose = (w: number): void => {
        if (w === window) draw();
      };
      exposeListeners.add(onExpose);
      send(8, 0, u32s(window)); // MapWindow
      const failed = await sync();
      if (failed.size > 0) throw new X11Error(`the X display refused the remote-control banner (X error ${[...failed.values()].join(", ")})`);
      const keepOnTop = setInterval(raise, 1000);
      keepOnTop.unref();
      return {
        window: window as WindowId,
        remove() {
          clearInterval(keepOnTop);
          exposeListeners.delete(onExpose);
          if (!closed) send(4, 0, u32s(window)); // DestroyWindow
        },
      };
    },

    topLevelOf,

    rectOf,

    /** The visible top-level window on top at a screen point, leaving out `skip`, or undefined over the bare root. */
    async windowAt(p: { x: number; y: number }, skip?: WindowId): Promise<WindowId | undefined> {
      for (const w of (await children(root)).reverse()) {
        if (w === skip || (await ask(3, 0, u32s(w)))[26] !== VIEWABLE) continue; // GetWindowAttributes: map state
        const r = await rectOf(w as WindowId);
        if (p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height) return w as WindowId;
      }
      return undefined;
    },

    /** A top-level window's id, and its title, class and program, read from its application's window. Missing ones are empty. */
    async describe(top: WindowId): Promise<WindowInfo> {
      const w = await clientOf(top);
      const title = (await property(w, await atom("_NET_WM_NAME")))?.toString("utf8") ?? (await property(w, XA_WM_NAME))?.toString("latin1") ?? "";
      const [instance = "", wmClass = ""] = ((await property(w, XA_WM_CLASS))?.toString("latin1") ?? "").split("\0");
      const pid = await property(w, await atom("_NET_WM_PID"));
      let program = "";
      if (pid?.length === 4) {
        try {
          program = readFileSync(`/proc/${pid.readUInt32LE(0)}/comm`, "utf8").trim();
        } catch {
          // the program is gone, or runs where this client cannot see it
        }
      }
      return { id: String(top), title, class: wmClass || instance, program };
    },

    /**
     * True when another program holds the keyboard, as a window manager's open menu does. Keys then go to it, whatever
     * has the focus. Found by grabbing the keyboard and letting go at once.
     */
    async keyboardGrabbed(): Promise<boolean> {
      const body = Buffer.alloc(12);
      body.writeUInt32LE(root, 0); // grab window; the time stays 0, the current time
      body.writeUInt8(1, 8); // pointer mode: asynchronous
      body.writeUInt8(1, 9); // keyboard mode: asynchronous
      const status = (await ask(31, 0, body))[1]; // GrabKeyboard
      if (status === 0) send(32, 0, u32s(0)); // UngrabKeyboard
      return status !== 0; // AlreadyGrabbed or Frozen
    },

    /** The top-level window that typed keys go to now, or undefined when they go nowhere. */
    keyboardTarget,

    /**
     * Types `keysyms` one at a time, `gapMs` apart, while `window` has the keyboard. Each key's check and its press and
     * release run under one server grab, so no other program can move the keyboard in between. A keysym the keyboard
     * has no key for goes on a spare keycode, as xdotool does. Resolves with how many were typed: fewer than all once
     * the keyboard is on another window, which then gets none of them. Rejects with `signal.reason` when `signal` aborts.
     */
    async typeWhileFocused(window: WindowId | undefined, keysyms: number[], gapMs: number, signal: AbortSignal): Promise<number> {
      const xtest = await xtestOpcode();
      const map = await keyboardMapping();
      const group = await keyboardGroup();
      const codes = Array.from({ length: maxKeycode - minKeycode + 1 }, (_, i) => minKeycode + i);
      const shiftCode = codes.find((code) => map.symbols(code).includes(XK_SHIFT_L));
      const spare = codes.findLast((code) => map.symbols(code).every((s) => s === 0)); // the highest free keycode, as xdotool picks
      /**
       * The first key that types each keysym in the group in use, without Shift if one does. A key with nothing in the
       * second group's columns has one group, which XKB uses whatever the group. Groups 3 and 4 use `spare`.
       */
      const keys = new Map<number, { code: number; shift: boolean }>();
      for (const shift of group < 2 && shiftCode !== undefined ? [false, true] : group < 2 ? [false] : []) {
        for (const code of codes) {
          const symbols = map.symbols(code);
          const first = symbols[2 * group] || symbols[2 * group + 1] ? 2 * group : 0;
          const keysym = symbols[first + Number(shift)] ?? 0;
          if (keysym !== 0 && !keys.has(keysym)) keys.set(keysym, { code, shift });
        }
      }
      let bound = 0;
      try {
        for (let typed = 0; typed < keysyms.length; typed++) {
          if (typed > 0) await sleep(gapMs, undefined, { signal });
          signal.throwIfAborted();
          const keysym = keysyms[typed]!;
          const key = keys.get(keysym);
          if (!key && spare === undefined) throw new X11Error("the keyboard has no free key to type a character it has no key for");
          send(36, 0, Buffer.alloc(0)); // GrabServer
          try {
            if ((await keyboardTarget()) !== window) return typed;
            if (!key && bound !== keysym) {
              bindKeycode(spare!, keysym, map.perKeycode);
              bound = keysym;
            }
            const code = key?.code ?? spare!;
            if (key?.shift) fakeInput(xtest, KEY_PRESS, shiftCode!);
            fakeInput(xtest, KEY_PRESS, code);
            fakeInput(xtest, KEY_RELEASE, code);
            if (key?.shift) fakeInput(xtest, KEY_RELEASE, shiftCode!);
          } finally {
            if (!closed) send(37, 0, Buffer.alloc(0)); // UngrabServer
          }
          if ((await sync()).size > 0) throw new X11Error("the X display refused a typed key");
        }
        return keysyms.length;
      } finally {
        if (bound !== 0 && !closed) {
          await sleep(UNBIND_AFTER_MS);
          if (!closed) bindKeycode(spare!, 0, map.perKeycode);
        }
      }
    },

    /**
     * Lets go of every key and mouse button that is down. An xdotool killed between a press and its release leaves
     * that key down, and the X server then repeats it until something lets go.
     */
    async releaseHeld(): Promise<void> {
      const xtest = await xtestOpcode();
      const fake = (type: number, detail: number): void => fakeInput(xtest, type, detail);
      const keymap = await ask(44, 0, Buffer.alloc(0)); // QueryKeymap
      for (let code = 8; code < 256; code++) if (keymap[8 + (code >> 3)]! & (1 << (code & 7))) fake(3, code); // KeyRelease
      const buttons = (await ask(38, 0, u32s(root))).readUInt16LE(24); // QueryPointer
      for (let b = 1; b <= 5; b++) if (buttons & (0x80 << b)) fake(5, b); // ButtonRelease
      await sync();
    },

    /** Resolves when the connection to the display is lost. */
    lost,

    /** Closes the connection. The X server then removes the banner and releases the stop key. */
    close(): void {
      closed = true;
      socket.end();
    },
  };
}
