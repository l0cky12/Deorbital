import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test as nodeTest } from "node:test";
import { aimOf, type ActionResult, type AppRule, type LaptopAction, type LocateResult, type Target } from "../../src/devices/actions.ts";
import type { Backend, WindowId } from "../backend.ts";
import { neverCaptureFile } from "../config.ts";
import { createDesktop, shotSize, type Desktop } from "../desktop.ts";
import { createSteps, PRIVATE_WINDOW } from "../steps.ts";
import { heldKeys, jpegSize, pixels, poll, quiet, screenPointOf, startLogWindow, startOwner, until, type Helper, type LogWindow } from "./win.ts";
import { keyCodes, openWindowsBackend, powershellPath, startHelper, windowsBackend } from "../windows.ts";

// Each action on this laptop's real screen, checked where it lands: in the log of a window that covers the screen.
// The screen is whatever size and scale this laptop has, so every expected point is computed from the size the
// backend reports. The suite moves the real mouse and types on the real keyboard.

const WINDOWS = process.platform === "win32";
const test = (name: string, fn: () => Promise<void> | void): Promise<void> => nodeTest(name, { skip: !WINDOWS && "needs Windows" }, fn);

let backend: Backend;
let owner: Helper;
let home: string;
let desktop: Desktop;
let log: LogWindow;
let eventLog: { id: string; title: string; class: string; program: string };
let shot: { width: number; height: number };
let screen: { width: number; height: number };

before(async () => {
  if (!WINDOWS) return;
  backend = await openWindowsBackend(process.env);
  owner = await startOwner();
  screen = backend.screen;
  shot = shotSize(screen);
});
after(() => {
  if (!WINDOWS) return;
  backend.close();
  owner.close();
});
beforeEach(async () => {
  if (!WINDOWS) return;
  home = mkdtempSync(join(tmpdir(), "deorbital-windows-desktop-"));
  desktop = createDesktop(backend, { home });
  log = await startLogWindow({ title: "Event log" });
  const described = await backend.describe(log.hwnd as WindowId, new AbortController().signal);
  eventLog = { id: String(log.hwnd), title: "Event log", class: described.class, program: described.program };
});
afterEach(async () => {
  if (!WINDOWS) return;
  await log.stop();
  rmSync(home, { recursive: true, force: true });
});

type Done = Awaited<ReturnType<Desktop["act"]>>;
const act = (action: LaptopAction): Promise<Done> => desktop.act(action, new AbortController().signal);

const ALL: AppRule[] = [{ app: "powershell" }]; // the log windows run in powershell.exe
const locate = (aim: { x: number; y: number } | "keyboard"): Promise<LocateResult> =>
  createSteps(desktop, home).handle({ type: "locate", aim }, new AbortController().signal) as Promise<LocateResult>;
const actStep = (action: LaptopAction, allowed: AppRule[], approved: Target): Promise<ActionResult> =>
  createSteps(desktop, home).handle({ type: "act", action, allowed, approved }, new AbortController().signal) as Promise<ActionResult>;
/** Locates the action's window first and sends it as the approved one, the way the server does. */
async function step(action: LaptopAction, allowed: AppRule[] = ALL): Promise<ActionResult> {
  const aim = aimOf(action);
  const located = aim && (await locate(aim));
  return actStep(action, allowed, located && located.ok ? located.target : null);
}

function ok<T extends Done | ActionResult>(result: T): Extract<T, { ok: true }> {
  assert.ok(result.ok, result.ok ? "" : result.error);
  return result as Extract<T, { ok: true }>;
}

/** Where a screenshot pixel is on the screen, in the log window's coordinates (the window's own origin added). */
const at = (x: number, y: number): { x: number; y: number } => {
  const p = screenPointOf({ x, y }, screen, shot);
  return { x: log.bounds.x + p.x, y: log.bounds.y + p.y };
};

/** Clicks the log window, as its owner would, so that it holds the keyboard focus. Not through the client. */
async function focusLog(): Promise<void> {
  await owner.request("click", { x: 5, y: 5, button: "left", count: 1 });
  await poll(() => (log.events("mousedown").length > 0 ? true : undefined), "the log window took the click");
  log.clear();
}

test("the screenshot fits 1280 by 800, keeps the screen's shape, and never grows a small screen", () => {
  assert.deepEqual(shotSize({ width: 1920, height: 1200 }), { width: 1280, height: 800 });
  assert.deepEqual(shotSize({ width: 1920, height: 1080 }), { width: 1280, height: 720 });
  assert.deepEqual(shotSize({ width: 1024, height: 768 }), { width: 1024, height: 768 });
});

test("a screenshot is a JPEG of the screen at the screenshot size, and shows what is on it", async () => {
  const { screenshot } = ok(await act({ type: "screenshot" }));
  assert.equal(screenshot.mime, "image/jpeg");
  assert.deepEqual([screenshot.width, screenshot.height], [shot.width, shot.height]);
  const jpeg = Buffer.from(screenshot.data, "base64");
  assert.deepEqual(jpegSize(jpeg), shot, "the JPEG itself is the screenshot size");
  assert.ok(jpeg.length < 300_000, `a plain screen stays small (${jpeg.length} bytes)`);
  const [centre, corner] = await pixels(screenshot.data, [{ x: Math.floor(shot.width / 2), y: Math.floor(shot.height / 2) }, { x: 3, y: shot.height - 3 }]);
  assert.ok(centre!.r > 235 && centre!.g > 235 && centre!.b > 235, `the log window shows white: ${JSON.stringify(centre)}`);
  assert.ok(corner!.r > 235 && corner!.g > 235 && corner!.b > 235, `all the way to the corner: ${JSON.stringify(corner)}`);
});

test("clicks land on the screen pixel under the screenshot pixel, with the button asked for", async () => {
  ok(await act({ type: "click", x: 640, y: 360 }));
  ok(await act({ type: "click", x: 100, y: 50, button: "right" }));
  ok(await act({ type: "click", x: shot.width - 1, y: shot.height - 1, button: "middle" }));
  const presses = log.events("mousedown").map((e) => ({ x: e.x, y: e.y, button: e.button }));
  assert.deepEqual(presses, [
    { ...at(640, 360), button: "left" },
    { ...at(100, 50), button: "right" },
    { x: log.bounds.x + screen.width - 1, y: log.bounds.y + screen.height - 1, button: "middle" },
  ]);
  assert.equal(log.events("mouseup").length, 3, "every press was let go");
});

test("a double click is two left presses at one point, and a move only moves", async () => {
  ok(await act({ type: "double_click", x: 200, y: 300 }));
  ok(await act({ type: "move", x: 400, y: 500 }));
  assert.deepEqual(
    log.events("mousedown").map((e) => [e.x, e.y, e.button]),
    [
      [at(200, 300).x, at(200, 300).y, "left"],
      [at(200, 300).x, at(200, 300).y, "left"],
    ],
  );
  assert.equal(log.events("mousedown").filter((e) => e.double).length, 1, "Windows took the two presses as a double click");
  assert.deepEqual(log.events("mousemove").at(-1) && { x: log.events("mousemove").at(-1)!.x, y: log.events("mousemove").at(-1)!.y }, at(400, 500));
  assert.equal(log.events("mousedown").length, 2, "the move pressed nothing");
});

test("a scroll turns the wheel the asked number of steps, at the point, in each direction", async () => {
  ok(await act({ type: "scroll", x: 640, y: 360, direction: "down", amount: 3 }));
  ok(await act({ type: "scroll", x: 640, y: 360, direction: "up", amount: 1 }));
  ok(await act({ type: "scroll", x: 640, y: 360, direction: "left", amount: 1 }));
  ok(await act({ type: "scroll", x: 640, y: 360, direction: "right", amount: 2 }));
  const wheel = log.events("wheel");
  assert.deepEqual(
    wheel.map((e) => [e.horizontal ? "h" : "v", e.delta]),
    [["v", -120], ["v", -120], ["v", -120], ["v", 120], ["h", -120], ["h", 120], ["h", 120]],
  );
  assert.ok(wheel.every((e) => e.x === at(640, 360).x && e.y === at(640, 360).y), "each step at the point");
});

test("typed text and key chords arrive as those keys", async () => {
  await focusLog();
  ok(await act({ type: "type", text: "Hi é€\u{1F600}\tA\r\nb" }));
  ok(await act({ type: "key", keys: "ctrl+s" }));
  ok(await act({ type: "key", keys: "Return" }));
  ok(await act({ type: "key", keys: "ctrl+shift+Page_Down" }));
  ok(await act({ type: "key", keys: "F5" }));
  const chars = log.events("char").map((e) => e.code);
  assert.deepEqual(chars, [0x48, 0x69, 0x20, 0xe9, 0x20ac, 0xd83d, 0xde00, 0x09, 0x41, 0x0d, 0x62, 0x13, 0x0d], "the text, with the emoji as its surrogate pair, a tab, one Return for the CRLF, then ctrl+s's control character and Return");
  const downs = log.events("keydown").map((e) => e.vk);
  assert.ok(downs.includes(0x53), "s went down");
  const s = log.events("keydown").find((e) => e.vk === 0x53);
  assert.equal(s!.ctrl, true, "s was pressed with Control held");
  const next = log.events("keydown").find((e) => e.vk === 0x22);
  assert.deepEqual([next!.ctrl, next!.shift], [true, true], "Page Down arrived with both modifiers");
  assert.ok(downs.includes(0x74), "F5 arrived");
  assert.equal(log.events("keydown").length, log.events("keyup").length, "every key went up again");
  assert.deepEqual(heldKeys(log), []);
});

test("key names the server sends map to Windows keys, and an unknown one is refused by name", () => {
  assert.deepEqual(keyCodes("ctrl+s"), [0x11, 0x53]);
  assert.deepEqual(keyCodes("Control_L+Alt_L+Delete"), [0x11, 0x12, 0x2e]);
  assert.deepEqual(keyCodes("super"), [0x5b]);
  assert.deepEqual(keyCodes("Page_Down"), [0x22]);
  assert.deepEqual(keyCodes("F12"), [0x7b]);
  assert.deepEqual(keyCodes("minus"), ["-"], "punctuation is found on the receiving window's layout by the helper");
  assert.deepEqual(keyCodes("ctrl+plus"), [0x11, "+"]);
  assert.deepEqual(keyCodes("A"), [0x10, 0x41], "a capital letter takes Shift");
  assert.deepEqual(keyCodes("shift+A"), [0x10, 0x41], "Shift is not pressed twice");
  assert.deepEqual(keyCodes("KP_5"), [0x65]);
  assert.deepEqual(keyCodes("5"), [0x35]);
  assert.throws(() => keyCodes("ctrl+Hyper_L"), /does not know a key called "Hyper_L"/);
  assert.throws(() => keyCodes("constructor"), /does not know a key called "constructor"/);
  assert.throws(() => keyCodes("ctrl+"), /empty key name/);
});

test("an unknown key name is an ok: false result naming it, and nothing is pressed", async () => {
  await focusLog();
  const result = await act({ type: "key", keys: "ctrl+Hyper_L" });
  assert.deepEqual(result, { ok: false, error: 'this client does not know a key called "Hyper_L"' });
  assert.equal(log.events("keydown").length, 0);
});

/** A helper that reports the screen `reported` now, whatever it was at the start. */
const fakeHelper = (started: { width: number; height: number }, reported: { width: number; height: number }, elevated = false): Helper =>
  ({ ready: { screen: { x: 0, y: 0, ...started }, scale: 1, elevated }, request: async () => ({ screen: { x: 0, y: 0, ...reported } }), idle: async () => {}, close() {}, gone: new Promise<string>(() => {}), onStopKey: undefined }) as Helper;

test("a change of screen size is noticed, so clicks are never mapped with the old scale", async () => {
  assert.equal(await desktop.resized(), undefined);
  const changed = createDesktop(windowsBackend(fakeHelper({ width: 1920, height: 1200 }, { width: 1280, height: 1024 })), { home });
  assert.deepEqual(await changed.resized(), { width: 1280, height: 1024 });
  assert.equal(await createDesktop(windowsBackend(fakeHelper({ width: 1280, height: 1024 }, { width: 1280, height: 1024 })), { home }).resized(), undefined);
});

test("a helper that runs as administrator is refused and closed", () => {
  let closed = false;
  const helper = { ...fakeHelper({ width: 1, height: 1 }, { width: 1, height: 1 }, true), close: () => void (closed = true) };
  assert.throws(() => windowsBackend(helper), /Do not run the client as administrator/);
  assert.ok(closed, "the helper was stopped, so its banner and hotkey do not linger");
});

test("a point outside the screenshot is refused, and nothing is clicked", async () => {
  const result = await act({ type: "click", x: shot.width, y: 10 });
  assert.deepEqual(result, { ok: false, error: `(${shot.width}, 10) is outside the screenshot, which is ${shot.width} by ${shot.height}` });
  assert.equal(log.events("mousedown").length, 0);
});

test("a never-capture window is black in screenshots, and clicks on it and typing into it are refused", async () => {
  const box = { x: log.bounds.x + Math.floor(screen.width * 0.75), y: log.bounds.y + 100, width: 300, height: 200 };
  const bank = await startLogWindow({ title: "My Bank - Login", bounds: box, color: [200, 220, 255] });
  try {
    const inside = { x: Math.floor(((box.x - log.bounds.x + 150) * shot.width) / screen.width), y: Math.floor(((box.y - log.bounds.y + 100) * shot.height) / screen.height) };
    const click = { x: inside.x, y: inside.y };
    const before = ok(await act({ type: "screenshot" }));
    const [shows] = await pixels(before.screenshot.data, [inside]);
    assert.ok(shows!.r < 230 && shows!.b > 240, `without a rule the window shows its colour: ${JSON.stringify(shows)}`);

    writeFileSync(neverCaptureFile(home), "# private\n- Login\nmy BANK\n");
    const after = ok(await act({ type: "screenshot" }));
    const [blank, rest] = await pixels(after.screenshot.data, [inside, { x: 300, y: 300 }]);
    assert.ok(blank!.r < 30 && blank!.g < 30 && blank!.b < 30, `the window is painted black: ${JSON.stringify(blank)}`);
    assert.ok(rest!.r > 235, "the rest of the screen still shows");

    // The owner clicks the bank window so it holds the keyboard, which the client may not do.
    await owner.request("click", { x: box.x - log.bounds.x + 150, y: box.y - log.bounds.y + 100, button: "left", count: 1 });
    await poll(() => (bank.events("mousedown").length > 0 ? true : undefined), "the bank window took the owner's click");
    bank.clear();
    log.clear();

    assert.deepEqual(await step({ type: "click", ...click }), { ok: false, error: PRIVATE_WINDOW });
    assert.deepEqual(await step({ type: "move", ...click }), { ok: false, error: PRIVATE_WINDOW });
    assert.deepEqual(await locate(click), { ok: false, error: PRIVATE_WINDOW }, "its title never leaves the laptop");
    assert.equal(await desktop.windowAt(click, new AbortController().signal), "private");
    assert.deepEqual(await step({ type: "type", text: "hunter2" }), { ok: false, error: PRIVATE_WINDOW });
    assert.deepEqual(await step({ type: "key", keys: "Return" }), { ok: false, error: PRIVATE_WINDOW });
    assert.deepEqual(await step({ type: "type_secret", text: "hunter2" }), { ok: false, error: PRIVATE_WINDOW });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(bank.events("mousedown", "mousemove", "keydown", "char").length, 0, "nothing reached the private window");

    ok(await step({ type: "click", x: 200, y: 200 }));
    assert.equal(log.events("mousedown").length, 1, "a click elsewhere still works");
  } finally {
    await bank.stop();
  }
});

test("a never-capture rule matches the program name too, and the window comes back with its rectangle", async () => {
  const rules = ["powershell"]; // the log window runs in powershell.exe
  const found = await backend.privateWindows(rules, new AbortController().signal);
  assert.ok(found.has(log.hwnd as never), "the log window is found by its program name");
  assert.deepEqual(found.get(log.hwnd as never), { x: 0, y: 0, width: log.bounds.width, height: log.bounds.height }, "its rectangle is relative to the screen's origin");
  assert.equal((await backend.privateWindows(["no such window anywhere"], new AbortController().signal)).size, 0);
  assert.equal((await backend.privateWindows([], new AbortController().signal)).size, 0);
});

test("an action called off stops at once, gives no result, and leaves no key held down", async () => {
  await focusLog();
  for (const stopAfterMs of [100, 173, 251, 330, 412]) {
    const control = new AbortController();
    const typing = desktop.act({ type: "type", text: "a".repeat(400) }, control.signal);
    await new Promise((r) => setTimeout(r, stopAfterMs));
    control.abort();
    await assert.rejects(typing, { name: "AbortError" });
    assert.deepEqual(heldKeys(log), [], `no key is down right after the stop at ${stopAfterMs} ms`);
  }
  await quiet(log);
  const typed = log.events("char").length;
  assert.ok(typed > 0 && typed < 5 * 400, `some keys arrived before each stop, not all (${typed})`);
  assert.equal(log.events("keydown").length, log.events("keyup").length, "every key pressed was let go");
  assert.deepEqual(heldKeys(log), []);
});

test("a punctuation key is found on the keyboard layout, with the Shift it needs there", async () => {
  await focusLog();
  ok(await act({ type: "key", keys: "at" }));
  ok(await act({ type: "key", keys: "minus" }));
  await quiet(log);
  assert.deepEqual(log.events("char").map((e) => String.fromCharCode(e.code!)), ["@", "-"]);
  assert.deepEqual(heldKeys(log), []);
});

test("typed text and keys go only to the window that had the keyboard when the action began", async () => {
  await focusLog();
  log.clear();
  // The backend pins each character of an action to the window the helper's "focus" gave at its start.
  await assert.rejects(owner.request("text", { text: "x", window: log.hwnd + 1 }), /keyboard moved to another window/);
  await assert.rejects(owner.request("keys", { keys: [0x41], window: log.hwnd + 1 }), /keyboard moved to another window/);
  await owner.request("text", { text: "y", window: log.hwnd });
  await quiet(log);
  assert.deepEqual(log.events("char").map((e) => String.fromCharCode(e.code!)), ["y"], "only the input pinned to the window with the keyboard arrived");
});

test("after the stop key the helper sends no more input, whatever was already asked of it", async () => {
  const helper = await startHelper(process.env);
  const own = windowsBackend(helper);
  try {
    let pressed = false;
    await own.grabStopKey(() => (pressed = true));
    await owner.request("keys", { keys: [0x11, 0x12, 0x10, 0x1b] }); // Ctrl+Alt+Shift+Esc, pressed by the owner
    await poll(() => (pressed ? true : undefined), "the stop key reached the client");
    log.clear();
    await assert.rejects(own.click({ x: 200, y: 200 }, "left", 1, new AbortController().signal), /stop key was pressed/);
    await assert.rejects(own.type("abc", new AbortController().signal), /stop key was pressed/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(log.events("mousedown", "char").length, 0, "nothing arrived after the stop key");
  } finally {
    own.close();
  }
});

test("moving monitors around counts as a new screen even when the total size stays the same", async () => {
  const real = await startHelper(process.env);
  const { x, y, width, height } = real.ready.screen;
  real.close();
  const fake = (now: { x: number; y: number; width: number; height: number }) =>
    windowsBackend({ ...real, ready: { ...real.ready, screen: { x, y, width, height } }, request: async (op: string) => (op === "size" ? { screen: now } : {}) } as Helper);
  assert.equal(await fake({ x, y, width, height }).resized(), undefined);
  assert.deepEqual(await fake({ x: x - width / 2, y, width, height }).resized(), { width, height }, "the origin moved, so screenshot points land elsewhere");
});

test("the elevation check reads the integrity level of a process, and refuses one it cannot read", async () => {
  const own = (await owner.request("check", { pid: process.pid })) as { refusal: string | null; own: number };
  assert.equal(own.refusal, null, "a program of the same user at the same level is allowed");
  assert.equal(own.own, 0x2000, "the helper runs at medium integrity, as a user's programs do");
  for (const pid of [4, 0x7fffff00]) {
    const unreadable = (await owner.request("check", { pid })) as { refusal: string | null };
    assert.match(unreadable.refusal ?? "", /cannot tell whether that window runs as administrator/, `pid ${pid} cannot be read, so it is refused`);
  }
});

test("a helper that cannot start is an error that says so, not a hang", async () => {
  await assert.rejects(startHelper({ ...process.env, SystemRoot: join(home, "nowhere") }), /The Windows helper did not start: could not start: spawn .*ENOENT/);
});

test("the laptop names the window at a point, and the window with the keyboard, by title, class and program", async () => {
  const box = { x: log.bounds.x + Math.floor(screen.width * 0.75), y: log.bounds.y + 100, width: 300, height: 200 };
  const editor = await startLogWindow({ title: "Notes - Editor", bounds: box });
  try {
    const inside = { x: Math.floor(((box.x - log.bounds.x + 150) * shot.width) / screen.width), y: Math.floor(((box.y - log.bounds.y + 100) * shot.height) / screen.height) };
    const { class: editorClass, program } = await backend.describe(editor.hwnd as WindowId, new AbortController().signal);
    const editorInfo = { id: String(editor.hwnd), title: "Notes - Editor", class: editorClass, program };
    assert.equal(eventLog.program, "powershell", "the program is the process name without .exe");
    assert.deepEqual(await locate(inside), { ok: true, target: editorInfo });
    assert.deepEqual(await locate({ x: 10, y: 10 }), { ok: true, target: eventLog }, "the window on top at that point");
    await owner.request("click", { x: box.x - log.bounds.x + 150, y: box.y - log.bounds.y + 100, button: "left", count: 1 });
    await poll(() => (editor.events("mousedown").length > 0 ? true : undefined), "the editor took the owner's click");
    assert.deepEqual(await locate("keyboard"), { ok: true, target: editorInfo }, "the keyboard follows the focused window");
    await focusLog();
    assert.deepEqual(await locate("keyboard"), { ok: true, target: eventLog });
  } finally {
    await editor.stop();
  }
});

test("a point on the banner is the window under it, and a window that is gone cannot be described", async () => {
  const signal = new AbortController().signal;
  await backend.showBanner("Deorbital is controlling this laptop.");
  const [banner] = ((await owner.request("windows", { rules: ["Deorbital remote control"] })) as { windows: { x: number; y: number; width: number; height: number }[] }).windows;
  assert.ok(banner, "the banner is up");
  const under = await backend.windowAt({ x: Math.floor(banner.x + banner.width / 2), y: banner.y + 3 }, signal);
  assert.equal(under, log.hwnd, "the banner lets the point through to the window under it");
  await assert.rejects(backend.describe(0x7ffffff0 as WindowId, signal), /that window is gone/);
});

test("a screenshot shows the banner even right after another on-top window came up over it", async () => {
  await backend.showBanner("Deorbital is controlling this laptop.");
  const [banner] = ((await owner.request("windows", { rules: ["Deorbital remote control"] })) as { windows: { x: number; y: number; width: number; height: number }[] }).windows;
  assert.ok(banner, "the banner is up");
  const leftOfText = { x: Math.floor(((banner.x + 8) * shot.width) / screen.width), y: Math.floor(((banner.y + banner.height / 2) * shot.height) / screen.height) };
  const cover = await startLogWindow({ title: "On top of the banner" });
  try {
    const done = await act({ type: "screenshot" });
    assert.ok(done.ok, JSON.stringify(done));
    const [p] = await pixels(done.screenshot.data, [leftOfText]);
    assert.ok(p!.r > 140 && p!.r > p!.g + 80, `the red banner is in the screenshot: ${JSON.stringify(p)}`);
  } finally {
    await cover.stop();
  }
});

test("an action on a window outside the allowed apps is refused on the laptop, and nothing reaches it", async () => {
  await focusLog();
  const refused = await step({ type: "click", x: 300, y: 300 }, [{ app: "firefox" }]);
  assert.deepEqual(refused, { ok: false, error: "powershell is not one of the apps this bot may use", target: eventLog });
  assert.deepEqual(await step({ type: "type", text: "x" }, []), { ok: false, error: "powershell is not one of the apps this bot may use", target: eventLog });
  assert.deepEqual(await step({ type: "click", x: 300, y: 300 }, [{ app: "powershell", title: "other" }]), refused, "a title rule narrows");
  assert.equal(log.events("mousedown", "char").length, 0);

  const plain = ok(await step({ type: "screenshot" }, []));
  assert.equal(plain.target, null, "a screenshot touches no window, so it needs no allowed app");
  assert.deepEqual(ok(await step({ type: "click", x: 300, y: 300 }, [{ app: "powershell", title: "event" }])).target, eventLog);
  assert.equal(log.events("mousedown").length, 1);
});

test("type_secret types the value, and a failure never echoes it", async () => {
  await focusLog();
  ok(await step({ type: "type_secret", text: "pw" }));
  await poll(() => (log.events("char").length >= 2 ? true : undefined), "the secret arrives");
  assert.deepEqual(log.events("char").map((e) => e.code), [0x70, 0x77]);
  const failing = createSteps({ ...desktop, act: async () => ({ ok: false as const, error: "the helper failed: could not type pw" }) }, home);
  const result = await failing.handle({ type: "act", action: { type: "type_secret", text: "pw" }, allowed: ALL, approved: eventLog }, new AbortController().signal);
  assert.deepEqual(result, { ok: false, error: "the secret could not be typed", target: eventLog });
});

test("typed text goes to the helper on its standard input, so no other program can read it in the process list", async () => {
  await focusLog();
  const typing = step({ type: "type_secret", text: "q".repeat(120) });
  let listings = 0;
  let helperSeen = false;
  while (log.events("char").length < 100) {
    const { stdout: lines } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"], { windowsHide: true });
    listings++;
    helperSeen ||= lines.includes("DEORBITAL_HELPER_SCRIPT"); // the helper loads its script from the path in that variable
    assert.ok(!lines.includes("qqq"), "no command line holds the text");
  }
  ok(await typing);
  assert.ok(listings > 0 && helperSeen, "the helper was running while the process list was read");
});

test("an action is refused when its window is no longer the one the owner approved, even if that app is allowed", async () => {
  await focusLog();
  const other = { ...eventLog, title: "Other document" };
  assert.deepEqual(await actStep({ type: "click", x: 300, y: 300 }, ALL, other), { ok: false, error: "the window changed after the owner approved this action", target: eventLog });
  assert.equal((await actStep({ type: "type_secret", text: "pw" }, ALL, other)).ok, false);
  assert.equal(log.events("mousedown", "char").length, 0, "nothing reached the window");
  ok(await actStep({ type: "click", x: 300, y: 300 }, ALL, eventLog));
});

test("a window title longer than the server accepts is cut to fit, and a never-capture line at its end still matches", async () => {
  const box = { x: log.bounds.x + Math.floor(screen.width * 0.75), y: log.bounds.y + 100, width: 300, height: 200 };
  const long = await startLogWindow({ title: `${"T".repeat(1500)} END`, bounds: box });
  try {
    const inside = { x: Math.floor(((box.x - log.bounds.x + 150) * shot.width) / screen.width), y: Math.floor(((box.y - log.bounds.y + 100) * shot.height) / screen.height) };
    const located = await locate(inside);
    assert.ok(located.ok);
    assert.equal(located.target?.title, "T".repeat(1000));
    writeFileSync(neverCaptureFile(home), "T END\n");
    assert.deepEqual(await locate(inside), { ok: false, error: PRIVATE_WINDOW });
  } finally {
    await long.stop();
  }
});

test("a never-capture line that matches only a window's program is refused, as it is blacked out", async () => {
  writeFileSync(neverCaptureFile(home), "powershell\n");
  assert.equal(await desktop.windowAt({ x: 10, y: 10 }, new AbortController().signal), "private");
  assert.deepEqual(await locate({ x: 10, y: 10 }), { ok: false, error: PRIVATE_WINDOW });
  assert.deepEqual(await actStep({ type: "click", x: 300, y: 300 }, ALL, eventLog), { ok: false, error: PRIVATE_WINDOW });
  assert.equal(log.events("mousedown").length, 0);
});

/** Minimises a window, as its owner would, through ShowWindow. Not through the client. */
async function minimize(hwnd: number): Promise<void> {
  const script = `Add-Type -Namespace Deorbital -Name Show -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hwnd, int cmd);'; [void][Deorbital.Show]::ShowWindow([System.IntPtr]${hwnd}, 6)`;
  await promisify(execFile)(powershellPath(process.env), ["-NoProfile", "-NonInteractive", "-Command", script]);
}

test("while a never-capture window is open, even minimised, Task View is black in screenshots", async () => {
  const box = { x: log.bounds.x + 100, y: log.bounds.y + 100, width: 300, height: 200 };
  const bank = await startLogWindow({ title: "My Bank - Login", bounds: box, color: [200, 220, 255] });
  try {
    writeFileSync(neverCaptureFile(home), "Login\n");
    await minimize(bank.hwnd);
    const middle = { x: Math.floor(shot.width / 2), y: Math.floor(shot.height / 2) };
    const [before] = await pixels(ok(await act({ type: "screenshot" })).screenshot.data, [middle]);
    assert.ok(before!.r > 235, `with no thumbnail view open, the screen still shows: ${JSON.stringify(before)}`);
    // The owner opens Task View, which draws a live thumbnail of every window, the minimised bank window too.
    await owner.request("keys", { keys: keyCodes("win+Tab") });
    // Task View covers the whole screen, the log window included, so the middle is black only when it is blanked.
    let seen = { r: -1, g: -1, b: -1 };
    await until(async () => {
      const result = await act({ type: "screenshot" });
      if (!result.ok) return false;
      [seen] = (await pixels(result.screenshot.data, [middle])) as [typeof seen];
      return seen.r < 30 && seen.g < 30 && seen.b < 30;
    }, "Task View is black in the screenshot", 10_000).catch((err: Error) => assert.fail(`${err.message}; the middle pixel is ${JSON.stringify(seen)}`));
  } finally {
    await owner.request("keys", { keys: keyCodes("Escape") }); // the owner closes Task View
    await bank.stop();
  }
});
