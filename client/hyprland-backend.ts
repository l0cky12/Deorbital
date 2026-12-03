import { readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import type { Button, Direction, WindowInfo } from "../src/devices/actions.ts";
import { HYPRLAND_PLATFORM, type Backend, type Point, type Rect, type Size, type WindowId } from "./backend.ts";
import {
  DEFAULT_SANDBOX,
  hyprland,
  HyprlandError,
  imageToLayout,
  KeyboardMovedError,
  logicalSize,
  MonitorChangedError,
  panelAt,
  realExec,
  rectOnMonitor,
  sameGeometry,
  topWindowAt,
  unknownLayers,
  usable,
  visibleOn,
  type Client,
  type Exec,
  type Hyprland,
  type Monitor,
} from "./hyprland.ts";
import { encodeJpeg, paintBlack, scaleTo, type Raster } from "./image.ts";
import { KEYBOARD_MOVED } from "./linux.ts";

const JPEG_QUALITY = 70;
/** How often the monitor is looked at while the client runs, to notice that it was unplugged. */
const WATCH_MS = 2000;
/** How many reads in a row may fail before Hyprland is taken as gone. */
const WATCH_FAILURES = 3;

export interface HyprlandBackendOptions {
  /** Runs the desktop tools. Tests replace it. */
  exec?: Exec;
  /** The workspace the bot may use. */
  sandbox?: string;
  /** The monitor to capture. Without one, the focused monitor. */
  monitor?: string;
  /** Namespaces of top and overlay layers that never take the keyboard. Undefined means none were chosen, and all input is refused. */
  allowedLayers?: readonly string[];
  /** The program name of a process, for `describe`. Tests replace it. */
  readProgram?: (pid: number) => string;
  /** Milliseconds between looks at the monitor. 0 turns the watch off. */
  watchMs?: number;
  /** Writes the finished screenshot. Tests replace it to read the pixels back. */
  encode?: (image: Raster, quality: number) => Buffer;
}

/**
 * The name of a process from `/proc`, or "" when it cannot be read: the executable's file name, which is whole, and else
 * `comm`, which the kernel cuts to 15 characters. A window's title and class are matched as well, so "" is not "allowed".
 */
function programOf(pid: number): string {
  if (!(pid > 0)) return "";
  try {
    return basename(readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ""));
  } catch {
    try {
      return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    } catch {
      return "";
    }
  }
}

/** A Hyprland window address ("0x5631efa25080") as the number `WindowId` is. Throws when it does not fit exactly. */
function idOf(address: string): WindowId {
  const n = Number(address);
  if (!/^0x[0-9a-f]+$/i.test(address) || !Number.isSafeInteger(n)) throw new HyprlandError("Hyprland gave a window address this client cannot use");
  return n as WindowId;
}

const addressOf = (id: WindowId): string => `0x${id.toString(16)}`;

const lower = (s: string): string => s.toLowerCase();

/**
 * Linux on Hyprland, as a `Backend`: the captured area is one monitor that shows the sandbox workspace, and its points
 * are that monitor's layout pixels. Every refusal is decided in `hyprland.ts`; this file maps the Backend's calls onto it.
 * Rejects when no monitor can be used, the sandbox is not showing on it, or the owner's key binds cannot be read.
 */
export async function openHyprlandBackend(opts: HyprlandBackendOptions = {}): Promise<Backend> {
  const sandbox = opts.sandbox ?? DEFAULT_SANDBOX;
  const h: Hyprland = hyprland(opts.exec ?? realExec, sandbox, opts.allowedLayers);
  const readProgram = opts.readProgram ?? programOf;
  const encode = opts.encode ?? encodeJpeg;

  // The monitor is chosen once. It is never assumed: the owner's choice, or else the one with the focus.
  const all = await h.monitors();
  const choices = usable(all);
  let chosen: Monitor | undefined;
  if (opts.monitor !== undefined) {
    chosen = choices.find((m) => m.name === opts.monitor);
    if (!chosen) throw new HyprlandError(`The monitor ${opts.monitor} is not one this client can use: it is not there, is switched off or mirrors another. Usable monitors: ${choices.map((m) => m.name).join(", ") || "none"}.`);
  } else {
    chosen = choices.find((m) => m.focused);
    if (!chosen) throw new HyprlandError(`No monitor has the focus. Name the monitor to use. Usable monitors: ${choices.map((m) => m.name).join(", ") || "none"}.`);
  }
  const monitor: Monitor = chosen;
  await h.showing(monitor.name, monitor, `The sandbox workspace ${sandbox} is not on screen`);
  // The owner's binds must be readable before any key can be allowed, so a desktop that cannot say is refused at the start.
  await h.binds();

  const screen: Size = logicalSize(monitor);
  const name = monitor.name;
  const aim = (at: Point): Point => {
    imageToLayout(monitor, at.x, at.y); // a point outside the monitor is refused here
    return at;
  };

  /** The monitor now, or why it is no longer the one this session started on. */
  const current = async (): Promise<Monitor> => {
    const found = (await h.monitors()).find((m) => m.name === name);
    if (!found || found.disabled || found.mirrored) throw new MonitorChangedError(`The monitor ${name} was unplugged, switched off or turned into a mirror, so the client cannot use it. Run the client again.`);
    return found;
  };

  /** The visible never-capture windows, as rectangles of the screenshot, and the window each is. */
  async function matching(rules: string[]): Promise<Map<WindowId, Rect>> {
    const found = new Map<WindowId, Rect>();
    if (rules.length === 0) return found;
    const [{ monitor: m, monitors }, clients] = await Promise.all([h.showing(name, monitor, "no window list"), h.clients()]);
    const wanted = rules.map(lower);
    for (const c of visibleOn(m, clients, monitors)) {
      const fields = [c.title, c.class, c.initialTitle, c.initialClass, readProgram(c.pid)].map(lower);
      if (!wanted.some((rule) => fields.some((f) => f.includes(rule)))) continue;
      const rect = rectOnMonitor(m, c.at, c.size);
      if (rect) found.set(idOf(c.address), rect);
    }
    return found;
  }

  const clientInfo = (c: Client): WindowInfo => ({ id: c.address, title: c.title, class: c.class, program: readProgram(c.pid) });

  const failures = { count: 0 };
  let timer: ReturnType<typeof setInterval> | undefined;
  let finish: (why: string) => void = () => {};
  const lost = new Promise<string>((resolve) => (finish = resolve));
  const watchMs = opts.watchMs ?? WATCH_MS;
  if (watchMs > 0) {
    timer = setInterval(() => {
      current().then(
        () => void (failures.count = 0),
        (err) => {
          // A monitor that is gone ends the session at once. A Hyprland that stops answering ends it after a few tries in a row.
          if (err instanceof MonitorChangedError) return finish(err.message);
          if (++failures.count >= WATCH_FAILURES) finish("Hyprland stopped answering, so the client stopped.");
        },
      );
    }, watchMs);
    // Not unref'd: whoever waits on `lost` must keep the process alive, and `close()` clears the timer.
  }

  return {
    platform: HYPRLAND_PLATFORM,
    screen,
    scale: monitor.scale === 1 ? undefined : monitor.scale, // the hello says a scale only when it is not 1

    privateWindows: (rules) => matching(rules),

    async keyboardTarget() {
      const { window } = await h.check("keyboard", name, monitor, "the keyboard target cannot be read");
      return idOf(window!.address);
    },

    async windowAt(at) {
      const point = aim(at);
      const { monitor: m, monitors, layers } = await h.check("move", name, monitor, "the window there cannot be read");
      const where = imageToLayout(m, point.x, point.y);
      const panel = panelAt(layers, m, where);
      if (panel) throw new HyprlandError(`that point is on a panel (${panel.namespace || "unnamed"}), not on a window`);
      const top = topWindowAt(visibleOn(m, await h.clients(), monitors), where);
      return top ? idOf(top.address) : undefined;
    },

    async describe(window) {
      const { monitor: m, monitors } = await h.showing(name, monitor, "no window description");
      const found = visibleOn(m, await h.clients(), monitors).find((c) => c.address === addressOf(window));
      if (!found) throw new HyprlandError("that window is no longer on the sandbox workspace");
      return clientInfo(found);
    },

    async capture(size, blank, signal) {
      // Layers are read before and after the copy: one that opened in between may show in it, so both lists are painted out.
      const before = await h.layers();
      const { monitor: m, image } = await h.grab(name, monitor, signal);
      const after = await h.layers();
      const layout = logicalSize(m);
      const covered: Rect[] = [...blank];
      for (const l of unknownLayers([...before, ...after], opts.allowedLayers)) {
        if (l.monitor !== m.name) continue;
        const rect = rectOnMonitor(m, l.at, l.size);
        if (rect) covered.push(rect);
      }
      // grim's image may be a pixel off the layout size at a fractional scale: the rectangles follow the image.
      const fx = image.width / layout.width;
      const fy = image.height / layout.height;
      paintBlack(image, covered.map((r) => ({ x: r.x * fx, y: r.y * fy, width: r.width * fx, height: r.height * fy })));
      return encode(scaleTo(image, size), JPEG_QUALITY);
    },

    async click(at, button: Button, count, signal) {
      const p = aim(at);
      await h.click(name, p.x, p.y, button, count, monitor, signal);
    },
    async move(at, signal) {
      const p = aim(at);
      await h.move(name, p.x, p.y, monitor, signal);
    },
    async scroll(at, direction: Direction, amount, signal) {
      const p = aim(at);
      await h.scroll(name, p.x, p.y, direction, amount, monitor, signal);
    },

    async type(text, signal) {
      try {
        await h.type(name, text, monitor, signal);
      } catch (err) {
        throw err instanceof KeyboardMovedError ? new Error(KEYBOARD_MOVED) : err;
      }
    },
    async key(keys, signal) {
      await h.key(name, keys, monitor, signal);
    },

    async releaseHeld() {
      // wlrctl only sends whole clicks, so no button can be left down. A modifier of a stopped `key` can be.
      await h.releaseModifiers();
    },

    async resized(): Promise<Size | undefined> {
      let now: Monitor;
      try {
        now = await current();
      } catch (err) {
        // A monitor that is gone ends the session. A single failed read does not: every input checks the monitor itself and
        // refuses with its own sentence, and `lost` ends the session if Hyprland stops answering.
        if (err instanceof MonitorChangedError) throw err;
        return undefined;
      }
      if (sameGeometry(now, monitor)) return undefined;
      const size = logicalSize(now);
      if (size.width !== screen.width || size.height !== screen.height) return size;
      // The size is the same but the monitor moved, turned or changed scale: a click would still land in the wrong place.
      throw new MonitorChangedError(`The monitor ${name} moved, turned or changed scale, so clicks would land in the wrong place. Run the client again.`);
    },

    // Phase 3 builds the stop key and the on-screen indicator. Until then this backend says so and does not start, rather than
    // run with no way to stop it and nothing on screen to say that the bot is in control.
    grabStopKey: () => Promise.reject(new Error("The Hyprland client has no stop key yet, so it does not run. It comes with the Hyprland service and its kill bind.")),
    showBanner: () => Promise.reject(new Error("The Hyprland client has no on-screen indicator yet, so it does not run. It comes with the Hyprland service.")),

    lost,
    close() {
      if (timer) clearInterval(timer);
      finish("The client closed.");
    },
  };
}
