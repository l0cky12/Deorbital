import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import type { ActionResult } from "../../src/devices/actions.ts";
import { neverCaptureFile } from "../config.ts";
import { createDesktop, shotSize, type Desktop } from "../desktop.ts";
import { connectX11, type X11 } from "../x11.ts";
import { inputStopped, pixel, startXev, startXvfb, xdotool, type Display, type Xev } from "./x.ts";

// Each action on a 1920 by 1080 Xvfb screen, checked where it lands: in the log of an xev window that covers the
// screen. Screenshots are 1280 by 720, so a screenshot pixel is 1.5 screen pixels.

let display: Display;
let x: X11;
let home: string;
let desktop: Desktop;
let xev: Xev;

before(async () => {
  display = await startXvfb(1920, 1080);
  x = await connectX11(display.env);
});
after(async () => {
  x.close();
  await display.stop();
});
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "deorbital-desktop-"));
  desktop = createDesktop(x, { home, env: display.env });
  xev = await startXev(display.env, "1920x1080+0+0", "Event log");
});
afterEach(async () => {
  await xev.stop();
  rmSync(home, { recursive: true, force: true });
});

const act = (action: Parameters<Desktop["act"]>[0]): Promise<ActionResult> => desktop.act(action, new AbortController().signal);

function ok(result: ActionResult): Extract<ActionResult, { ok: true }> {
  assert.ok(result.ok, result.ok ? "" : result.error);
  return result;
}

test("the screenshot fits 1280 by 800, keeps the screen's shape, and never grows a small screen", () => {
  assert.deepEqual(shotSize({ width: 1920, height: 1080 }), { width: 1280, height: 720 });
  assert.deepEqual(shotSize({ width: 2560, height: 1600 }), { width: 1280, height: 800 });
  assert.deepEqual(shotSize({ width: 1024, height: 768 }), { width: 1024, height: 768 });
});

test("a screenshot is a JPEG of the screen at the screenshot size", async () => {
  const { screenshot } = ok(await act({ type: "screenshot" }));
  assert.equal(screenshot.mime, "image/jpeg");
  assert.deepEqual([screenshot.width, screenshot.height], [1280, 720]);
  const jpeg = Buffer.from(screenshot.data, "base64");
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], "JPEG magic bytes");
  assert.ok(jpeg.length < 300_000, `a plain screen stays small (${jpeg.length} bytes)`);
  const white = await pixel(display.env, screenshot.data, 640, 360);
  assert.ok(white.r > 200 && white.g > 200 && white.b > 200, `the xev window shows white: ${JSON.stringify(white)}`);
});

test("clicks land on the screen pixel under the screenshot pixel, with the button asked for", async () => {
  ok(await act({ type: "click", x: 640, y: 360 }));
  ok(await act({ type: "click", x: 100, y: 50, button: "right" }));
  ok(await act({ type: "click", x: 1279, y: 719, button: "middle" }));
  const presses = xev.events("ButtonPress").map((e) => ({ root: e.root, button: e.button }));
  assert.deepEqual(presses, [
    { root: { x: 960, y: 540 }, button: 1 },
    { root: { x: 150, y: 75 }, button: 3 },
    { root: { x: 1919, y: 1079 }, button: 2 },
  ]);
});

test("a double click is two left presses at one point, and a move only moves", async () => {
  ok(await act({ type: "double_click", x: 200, y: 300 }));
  ok(await act({ type: "move", x: 400, y: 500 }));
  assert.deepEqual(
    xev.events("ButtonPress").map((e) => [e.root, e.button]),
    [
      [{ x: 300, y: 450 }, 1],
      [{ x: 300, y: 450 }, 1],
    ],
  );
  assert.deepEqual(xev.events("MotionNotify").at(-1)?.root, { x: 600, y: 750 });
  assert.equal(xev.events("ButtonPress").length, 2, "the move pressed nothing");
});

test("a scroll turns the wheel the asked number of steps, at the point, in each direction", async () => {
  ok(await act({ type: "scroll", x: 640, y: 360, direction: "down", amount: 3 }));
  ok(await act({ type: "scroll", x: 640, y: 360, direction: "up", amount: 1 }));
  ok(await act({ type: "scroll", x: 640, y: 360, direction: "left", amount: 1 }));
  ok(await act({ type: "scroll", x: 640, y: 360, direction: "right", amount: 2 }));
  const presses = xev.events("ButtonPress");
  assert.deepEqual(
    presses.map((e) => e.button),
    [5, 5, 5, 4, 6, 7, 7],
  );
  assert.ok(presses.every((e) => e.root?.x === 960 && e.root.y === 540));
});

test("typed text and key chords arrive as those keys", async () => {
  await xdotool(display.env, "mousemove", "500", "500"); // with no window manager, keys go to the window under the mouse
  ok(await act({ type: "type", text: "Hi there" }));
  ok(await act({ type: "key", keys: "ctrl+s" }));
  ok(await act({ type: "key", keys: "Return" }));
  const keys = xev.events("KeyPress").map((e) => e.key);
  assert.deepEqual(keys, ["Shift_L", "H", "i", "space", "t", "h", "e", "r", "e", "Control_L", "s", "Return"]);
  const s = xev.events("KeyPress").find((e) => e.key === "s");
  assert.equal(s!.state! & 0x4, 0x4, "s was pressed with Control held");
});

test("a change of screen size is noticed, so clicks are never mapped with the old scale", async () => {
  assert.equal(await desktop.resized(), undefined);
  const smaller: X11 = { ...x, rectOf: async () => ({ x: 0, y: 0, width: 1280, height: 1024 }) };
  assert.deepEqual(await createDesktop(smaller, { home, env: display.env }).resized(), { width: 1280, height: 1024 });
});

test("a point outside the screenshot is refused, and nothing is clicked", async () => {
  const result = await act({ type: "click", x: 1280, y: 10 });
  assert.deepEqual(result, { ok: false, error: "(1280, 10) is outside the screenshot, which is 1280 by 720" });
  assert.equal(xev.events("ButtonPress").length, 0);
});

test("a never-capture window is black in screenshots, and clicks on it and typing into it are refused", async () => {
  const bank = await startXev(display.env, "300x200+1500+100", "My Bank - Login");
  try {
    await xdotool(display.env, "mousemove", "1600", "200");
    const inside = { x: Math.floor(1600 / 1.5), y: Math.floor(200 / 1.5) };
    const before = ok(await act({ type: "screenshot" }));
    assert.ok((await pixel(display.env, before.screenshot.data, inside.x, inside.y)).r > 200, "without a rule the window shows");

    writeFileSync(neverCaptureFile(home), "# private\n- Login\nmy BANK\n"); // a line starting with - is text, not an xdotool option
    const after = ok(await act({ type: "screenshot" }));
    const blank = await pixel(display.env, after.screenshot.data, inside.x, inside.y);
    assert.ok(blank.r < 30 && blank.g < 30 && blank.b < 30, `the window is painted black: ${JSON.stringify(blank)}`);
    assert.ok((await pixel(display.env, after.screenshot.data, 300, 300)).r > 200, "the rest of the screen still shows");

    assert.deepEqual(await act({ type: "click", ...inside }), { ok: false, error: "that point is on a window the owner never shows to the bot" });
    assert.deepEqual(await act({ type: "type", text: "hunter2" }), { ok: false, error: "the keyboard is on a window the owner never shows to the bot" });
    assert.deepEqual(await act({ type: "key", keys: "Return" }), { ok: false, error: "the keyboard is on a window the owner never shows to the bot" });
    assert.equal(bank.events("ButtonPress").length + bank.events("KeyPress").length, 0, "nothing reached the private window");

    ok(await act({ type: "click", x: 200, y: 200 }));
    assert.equal(xev.events("ButtonPress").length, 1, "a click elsewhere still works");
  } finally {
    await bank.stop();
  }
});

test("an action called off stops at once, gives no result, and leaves no key held down", async () => {
  await xdotool(display.env, "mousemove", "500", "500");
  for (const stopAfterMs of [100, 173, 251, 330, 412]) {
    const control = new AbortController();
    const typing = desktop.act({ type: "type", text: "a".repeat(400) }, control.signal);
    await new Promise((r) => setTimeout(r, stopAfterMs));
    control.abort();
    await assert.rejects(typing, { name: "AbortError" });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(xev.events("KeyPress").length, xev.events("KeyRelease").length, `every key pressed was let go after the stop at ${stopAfterMs} ms`);
  }
  await inputStopped(xev, { pairs: true });
  const typed = xev.events("KeyPress").length;
  assert.ok(typed > 0 && typed < 5 * 400, `some keys arrived before each stop, not all (${typed})`);
});
