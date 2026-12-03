import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

// A throwaway X display for the client's tests, and an xev window that logs the input that reached it. Every
// program here gets an environment built from scratch around the Xvfb display, so nothing reaches the real desktop.

const NEEDED = ["Xvfb", "xev", "stdbuf", "xdotool", "import", "convert"];
const run = promisify(execFile);

/** Fails with what to install, instead of skipping: these tests are the proof that input arrives. */
export function requireTools(): void {
  const path = (process.env.PATH ?? "").split(delimiter);
  const missing = NEEDED.filter(
    (tool) =>
      !path.some((dir) => {
        try {
          accessSync(join(dir, tool), constants.X_OK);
          return true;
        } catch {
          return false;
        }
      }),
  );
  assert.deepEqual(missing, [], `The client tests need ${missing.join(", ")}. On Debian or Ubuntu: sudo apt install xvfb x11-utils xdotool imagemagick`);
}

export type Display = {
  /** The environment for any program that should see only this display. */
  env: NodeJS.ProcessEnv;
  stop(): Promise<void>;
};

/** Starts Xvfb on a display number it picks itself, so it never takes one in use. */
export async function startXvfb(width: number, height: number): Promise<Display> {
  requireTools();
  const xvfb = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", `${width}x${height}x24`, "-nolisten", "tcp"], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
  const number = await new Promise<string>((resolve, reject) => {
    let out = "";
    (xvfb.stdio[3] as NodeJS.ReadableStream).on("data", (b: Buffer) => {
      out += b.toString();
      if (out.includes("\n")) resolve(out.trim());
    });
    xvfb.once("exit", (code) => reject(new Error(`Xvfb exited with ${code}`)));
  });
  // HYPRLAND_INSTANCE_SIGNATURE too: with it, the client under test would take the test machine's own Hyprland for its desktop.
  const { WAYLAND_DISPLAY: _w, XDG_SESSION_TYPE: _s, XAUTHORITY: _a, HYPRLAND_INSTANCE_SIGNATURE: _h, ...rest } = process.env;
  const env = { ...rest, DISPLAY: `:${number}`, XDG_SESSION_TYPE: "x11", XAUTHORITY: "/nonexistent" };
  return {
    env,
    async stop() {
      if (xvfb.exitCode !== null) return;
      const exited = new Promise((r) => xvfb.once("exit", r));
      xvfb.kill();
      await exited;
    },
  };
}

export const xdotool = async (env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> => (await run("xdotool", args, { env })).stdout;

export type XEvent = { type: string; root?: { x: number; y: number }; button?: number; key?: string; state?: number };

/** An xev window and the events it logged, read from xev's own output. */
export type Xev = { id: string; events(type?: string): XEvent[]; stop(): Promise<void> };

/**
 * Opens an xev window at `geometry` (such as `400x300+10+20`) titled `title`, once it is on screen. xev sets no window
 * class, so this gives it `windowClass` (default "Xev"), as an application's toolkit would.
 */
export async function startXev(env: NodeJS.ProcessEnv, geometry: string, title: string, windowClass = "Xev", instance = windowClass.toLowerCase()): Promise<Xev> {
  // xev does not flush its output, so without stdbuf the last events wait in its buffer and seem to arrive late
  const xev: ChildProcess = spawn("stdbuf", ["-oL", "xev", "-geometry", geometry, "-name", title], { env, stdio: ["ignore", "pipe", "ignore"] });
  let log = "";
  xev.stdout!.on("data", (b: Buffer) => (log += b.toString()));
  const parse = (): XEvent[] =>
    log
      .split("\n\n")
      .filter((block) => block.trim())
      .map((block) => {
        const e: XEvent = { type: block.trim().split(" ")[0]! };
        const root = /root:\((-?\d+),(-?\d+)\)/.exec(block);
        if (root) e.root = { x: Number(root[1]), y: Number(root[2]) };
        const button = /button (\d+)/.exec(block);
        if (button) e.button = Number(button[1]);
        const key = /keysym 0x[0-9a-f]+, ([^)]+)\)/.exec(block);
        if (key) e.key = key[1];
        const state = /state 0x([0-9a-f]+)/.exec(block);
        if (state) e.state = parseInt(state[1]!, 16);
        return e;
      });
  await until(() => parse().some((e) => e.type === "MapNotify" || e.type === "Expose"), "the xev window is on screen");
  const id = (await xdotool(env, "search", "--name", `^${title}$`)).trim().split("\n")[0]!;
  await xdotool(env, "set_window", "--class", windowClass, "--classname", instance, id);
  return {
    id,
    events: (type) => parse().filter((e) => !type || e.type === type),
    async stop() {
      if (xev.exitCode !== null) return;
      const exited = new Promise((r) => xev.once("exit", r));
      xev.kill();
      await exited;
    },
  };
}

/** Waits for `check` to pass, polling, and fails with `what` after `ms`. */
export async function until(check: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The colour of one pixel of a JPEG, as 0 to 255 per channel. */
export async function pixel(env: NodeJS.ProcessEnv, jpegBase64: string, x: number, y: number): Promise<{ r: number; g: number; b: number }> {
  const out = await new Promise<string>((resolve, reject) => {
    const c = spawn("convert", ["jpeg:-", "-crop", `1x1+${x}+${y}`, "-depth", "8", "txt:-"], { env });
    let text = "";
    c.stdout.on("data", (b: Buffer) => (text += b.toString()));
    c.on("close", (code) => (code === 0 ? resolve(text) : reject(new Error(`convert exited with ${code}`))));
    c.stdin.end(Buffer.from(jpegBase64, "base64"));
  });
  const m = /\((\d+)(?:,(\d+),(\d+))?/.exec(out.split("\n")[1] ?? ""); // one value for a gray JPEG
  assert.ok(m, `convert read the pixel: ${out}`);
  const [r, g = r, b = r] = m.slice(1).map((v) => (v === undefined ? undefined : Number(v)));
  return { r: r!, g: g!, b: b! };
}

/**
 * Fails unless input stopped for good: past the X server's key-repeat delay nothing new arrived, so no key is held
 * down and repeating. A key already on its way when the stop came may land in the first second. With `pairs`, it
 * also fails when the window saw a key go down and never come up.
 */
export async function inputStopped(xev: Xev, opts: { pairs: boolean }): Promise<void> {
  await new Promise((r) => setTimeout(r, 1000));
  const count = xev.events().length;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(xev.events().length, count, "nothing arrived after the stop");
  if (!opts.pairs) return;
  const balance = new Map<string, number>();
  for (const e of xev.events()) if (e.type === "KeyPress" || e.type === "KeyRelease") balance.set(e.key!, (balance.get(e.key!) ?? 0) + (e.type === "KeyPress" ? 1 : -1));
  assert.deepEqual([...balance].filter(([, n]) => n !== 0), [], "every key pressed was let go");
  assert.equal(xev.events("ButtonPress").length, xev.events("ButtonRelease").length, "every button pressed was let go");
}
