import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import type { Rect } from "../backend.ts";
import { powershellPath, startHelper, type Helper } from "../windows.ts";
import { until } from "./x.ts";

export { until };

/** Polls until `check` returns something, and returns it. */
export async function poll<T>(check: () => T | undefined, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = check();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// The Windows counterpart of x.ts: a window that logs the input that reached it, and a few ways to look at the real
// desktop. These tests drive this laptop's own mouse and keyboard, so nothing else may use it while they run.

const XEV = join(dirname(fileURLToPath(import.meta.url)), "windows-xev.ps1");

export type LogEvent = { t: string; x?: number; y?: number; button?: string; double?: boolean; delta?: number; horizontal?: boolean; vk?: number; vks?: number[]; code?: number; ctrl?: boolean; alt?: boolean; shift?: boolean };

export type LogWindow = {
  hwnd: number;
  /** Where the window is, in physical screen pixels. */
  bounds: Rect;
  /** Every event so far of the kinds given, or of every kind but the held-key samples. */
  events(...kinds: string[]): LogEvent[];
  /** The keys the system reported as down at the last sample, whatever was cleared. Empty when nothing is held. */
  held(): number[];
  /** Forgets what happened so far, so a test can count from here. */
  clear(): void;
  stop(): Promise<void>;
};

/** Opens a topmost window that logs input, over the whole virtual screen unless `bounds` says otherwise. */
export async function startLogWindow(opts: { title: string; bounds?: Rect; color?: [number, number, number] }): Promise<LogWindow> {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-xev-"));
  const log = join(dir, "events.jsonl");
  const ready = join(dir, "ready.json");
  const { title, bounds, color = [255, 255, 255] } = opts;
  const child: ChildProcess = spawn(
    powershellPath(process.env),
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", XEV, "-Log", log, "-Ready", ready, "-Title", title, "-Bounds", bounds ? `${bounds.x},${bounds.y},${bounds.width},${bounds.height}` : "virtual", "-Color", color.join(",")],
    { stdio: "ignore" },
  );
  const failed = new Promise<never>((_, reject) => child.once("exit", (code) => reject(new Error(`the log window exited with code ${code}`))));
  failed.catch(() => {});
  const where = await Promise.race([
    poll(() => {
      try {
        return JSON.parse(readFileSync(ready, "utf8")) as { hwnd: number; x: number; y: number; width: number; height: number };
      } catch {
        return undefined;
      }
    }, "the log window is up"),
    failed,
  ]);
  let cleared = 0;
  const all = (): LogEvent[] =>
    readFileSync(log, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.endsWith("}"))
      .map((line) => JSON.parse(line) as LogEvent);
  return {
    hwnd: where.hwnd,
    bounds: { x: where.x, y: where.y, width: where.width, height: where.height },
    events: (...kinds) => all().slice(cleared).filter((e) => (kinds.length > 0 ? kinds.includes(e.t) : e.t !== "held")),
    held: () => all().filter((e) => e.t === "held").at(-1)?.vks ?? [],
    clear: () => void (cleared = all().length),
    async stop() {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const heldKeys = (w: LogWindow): number[] => w.held();

/** A second helper, used as the owner's hands: it clicks and types without the client's never-capture rules. */
export const startOwner = (): Promise<Helper> => startHelper(process.env);

/** The key codes this suite sends itself. */
export const VK = { ctrl: 0x11, alt: 0x12, shift: 0x10, escape: 0x1b, a: 0x41 };

/** Clicks near the log window's top left corner as the owner would, so the window holds the keyboard. */
export const clickLogWindow = (owner: Helper): Promise<unknown> => owner.request("click", { x: 5, y: 5, button: "left", count: 1 });

/** Waits until the log window has no key down and no new event for a moment, for a test that stopped input. */
export async function quiet(w: LogWindow, forMs = 400): Promise<void> {
  let last = -1;
  let since = Date.now();
  await until(() => {
    const n = w.events().length;
    if (n !== last) {
      last = n;
      since = Date.now();
    }
    return Date.now() - since >= forMs && heldKeys(w).length === 0;
  }, "the input stopped and no key is down", 15_000);
}

/** The pixels of a JPEG at the given points, as [r, g, b], decoded by System.Drawing. */
export async function pixels(jpegBase64: string, points: { x: number; y: number }[]): Promise<{ r: number; g: number; b: number }[]> {
  const script = `
Add-Type -AssemblyName System.Drawing
$in = [Console]::In.ReadToEnd() | ConvertFrom-Json
$bmp = New-Object System.Drawing.Bitmap (New-Object System.IO.MemoryStream (,[Convert]::FromBase64String($in.jpeg)))
ConvertTo-Json -Compress @($in.points | ForEach-Object { $c = $bmp.GetPixel($_.x, $_.y); @{ r = [int]$c.R; g = [int]$c.G; b = [int]$c.B } })`;
  const child = execFile(powershellPath(process.env), ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, maxBuffer: 1 << 24 });
  const out = new Promise<string>((resolve, reject) => {
    let text = "";
    child.stdout!.on("data", (d: string) => (text += d));
    child.once("exit", (code) => (code === 0 ? resolve(text) : reject(new Error(`pixel decode exited with ${code}`))));
  });
  child.stdin!.end(JSON.stringify({ jpeg: jpegBase64, points }));
  const parsed = JSON.parse(await out) as { r: number; g: number; b: number } | { r: number; g: number; b: number }[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** The width and height a JPEG says it has, read from its start-of-frame marker. */
export function jpegSize(jpeg: Buffer): { width: number; height: number } {
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], "JPEG magic bytes");
  for (let at = 2; at + 9 < jpeg.length; ) {
    assert.equal(jpeg[at], 0xff, "a JPEG marker");
    const marker = jpeg[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: jpeg.readUInt16BE(at + 5), width: jpeg.readUInt16BE(at + 7) };
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  throw new Error("no start-of-frame marker in the JPEG");
}

export function screenPointOf(shotPoint: { x: number; y: number }, screen: { width: number; height: number }, shot: { width: number; height: number }): { x: number; y: number } {
  return {
    x: Math.min(screen.width - 1, Math.floor(((shotPoint.x + 0.5) * screen.width) / shot.width)),
    y: Math.min(screen.height - 1, Math.floor(((shotPoint.y + 0.5) * screen.height) / shot.height)),
  };
}

export type { Helper };
