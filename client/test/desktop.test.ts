import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test as nodeTest } from "node:test";
import { aimOf, type ActionResult, type AppRule, type LaptopAction, type LocateResult, type Target } from "../../src/devices/actions.ts";
import { neverCaptureFile } from "../config.ts";
import { createDesktop, KEYBOARD_HELD, PRIVATE_WINDOWS_MOVING, shotSize, type Desktop } from "../desktop.ts";
import { KEYBOARD_MOVED, x11Backend } from "../linux.ts";
import { createSteps, PRIVATE_WINDOW } from "../steps.ts";
import { connectX11, type X11 } from "../x11.ts";
import { inputStopped, pixel, startXev, startXvfb, until, xdotool, type Display, type Xev } from "./x.ts";

const LINUX = process.platform === "linux";
const test = (name: string, fn: () => Promise<void> | void): Promise<void> => nodeTest(name, { skip: !LINUX && "needs Linux with X11" }, fn);

// Each action on a 1920 by 1080 Xvfb screen, checked where it lands: in the log of an xev window that covers the
// screen. Screenshots are 1280 by 720, so a screenshot pixel is 1.5 screen pixels.

let display: Display;
let x: X11;
let home: string;
let desktop: Desktop;
let xev: Xev;

before(async () => {
  if (!LINUX) return;
  display = await startXvfb(1920, 1080);
  x = await connectX11(display.env);
});
after(async () => {
  if (!LINUX) return;
  x.close();
  await display.stop();
});
beforeEach(async () => {
  if (!LINUX) return;
  home = mkdtempSync(join(tmpdir(), "deorbital-desktop-"));
  desktop = createDesktop(x11Backend(x, display.env), { home });
  xev = await startXev(display.env, "1920x1080+0+0", "Event log");
});
afterEach(async () => {
  if (!LINUX) return;
  await xev.stop();
  rmSync(home, { recursive: true, force: true });
});

type Done = Awaited<ReturnType<Desktop["act"]>>;
const act = (action: LaptopAction): Promise<Done> => desktop.act(action, new AbortController().signal);

const ALL: AppRule[] = [{ app: "Xev" }];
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
/** The xev window that covers the screen, as the laptop describes it. */
const eventLog = () => ({ id: xev.id, title: "Event log", class: "Xev", program: "" });

function ok<T extends Done | ActionResult>(result: T): Extract<T, { ok: true }> {
  assert.ok(result.ok, result.ok ? "" : result.error);
  return result as Extract<T, { ok: true }>;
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

test("a line break in typed text is the Return key, which GTK text views take as a new line", async () => {
  await xdotool(display.env, "mousemove", "500", "500");
  const before = xev.events("KeyPress").length;
  ok(await act({ type: "type", text: "a\nb\r\nc\n" }));
  assert.deepEqual(xev.events("KeyPress").slice(before).map((e) => e.key), ["a", "Return", "b", "Return", "c", "Return"]);
});

test("a tab in typed text is the Tab key, which a GTK text view takes as a tab", async () => {
  await xdotool(display.env, "mousemove", "500", "500");
  const before = xev.events("KeyPress").length;
  ok(await act({ type: "type", text: "a\tb" }));
  assert.deepEqual(xev.events("KeyPress").slice(before).map((e) => e.key), ["a", "Tab", "b"]);
});

test("characters the keyboard has no key for, such as é and €, are typed too", async () => {
  await xdotool(display.env, "mousemove", "500", "500");
  ok(await act({ type: "type", text: "é€a€" }));
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(xev.events("KeyPress").map((e) => e.key), ["eacute", "U20AC", "a", "U20AC"]);
});

for (const kind of ["type", "type_secret"] as const) {
  test(`${kind} stops, and fails, the moment the keyboard moves to another window, which gets none of the text`, async () => {
    await xdotool(display.env, "mousemove", "500", "500");
    const other = await startXev(display.env, "300x200+1500+100", "Other window");
    try {
      const typing = step({ type: kind, text: "a".repeat(400) });
      await until(() => xev.events("KeyPress").length >= 20, "some keys reached the first window");
      await xdotool(display.env, "windowfocus", other.id);
      const result = await typing;
      await inputStopped(other, { pairs: false });
      assert.equal(other.events("KeyPress").length, 0, "no key reached the other window");
      const error = kind === "type_secret" ? "the secret could not be typed" : KEYBOARD_MOVED;
      assert.deepEqual(result, { ok: false, error, target: eventLog() });
      assert.ok(xev.events("KeyPress").length < 400, "typing stopped before the end");
    } finally {
      await other.stop();
    }
  });
}

test("a change of screen size is noticed, so clicks are never mapped with the old scale", async () => {
  assert.equal(await desktop.resized(), undefined);
  const smaller: X11 = { ...x, rectOf: async () => ({ x: 0, y: 0, width: 1280, height: 1024 }) };
  assert.deepEqual(await createDesktop(x11Backend(smaller, display.env), { home }).resized(), { width: 1280, height: 1024 });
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

    assert.deepEqual(await step({ type: "click", ...inside }), { ok: false, error: PRIVATE_WINDOW });
    assert.deepEqual(await locate(inside), { ok: false, error: PRIVATE_WINDOW }, "its title never leaves the laptop");
    assert.deepEqual(await step({ type: "type", text: "hunter2" }), { ok: false, error: PRIVATE_WINDOW });
    assert.deepEqual(await step({ type: "key", keys: "Return" }), { ok: false, error: PRIVATE_WINDOW });
    assert.deepEqual(await step({ type: "type_secret", text: "hunter2" }), { ok: false, error: PRIVATE_WINDOW });
    assert.equal(bank.events("ButtonPress").length + bank.events("KeyPress").length, 0, "nothing reached the private window");

    ok(await step({ type: "click", x: 200, y: 200 }));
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

test("typing stops when the keyboard moves to another window mid-action, and that window gets no key", async () => {
  const vault = await startXev(display.env, "300x200+1500+100", "Password vault", "Vault");
  try {
    await xdotool(display.env, "mousemove", "500", "500"); // with no window manager, keys go to the window under the mouse
    const typing = act({ type: "type", text: "a".repeat(400) });
    await until(() => xev.events("KeyPress").length >= 5, "some keys reached the event log");
    await xdotool(display.env, "mousemove", "1600", "200"); // the keyboard now goes to the vault
    const done = await typing;
    await inputStopped(vault, { pairs: true });
    assert.equal(vault.events("KeyPress").length, 0, "no key reached the vault");
    assert.deepEqual(done, { ok: false, error: KEYBOARD_MOVED });
    assert.ok(xev.events("KeyPress").length < 400, "the rest was not typed into the event log either");
  } finally {
    await vault.stop();
  }
});

test("the laptop names the window at a point, and the window with the keyboard, by title and class", async () => {
  const editor = await startXev(display.env, "300x200+1500+100", "Notes - Editor", "Gedit");
  try {
    const inside = { x: Math.floor(1600 / 1.5), y: Math.floor(200 / 1.5) };
    assert.deepEqual(await locate(inside), { ok: true, target: { id: editor.id, title: "Notes - Editor", class: "Gedit", program: "" } });
    assert.deepEqual(await locate({ x: 10, y: 10 }), { ok: true, target: eventLog() }, "the window on top at that point");
    await xdotool(display.env, "mousemove", "1600", "200");
    assert.deepEqual(await locate("keyboard"), { ok: true, target: { id: editor.id, title: "Notes - Editor", class: "Gedit", program: "" } }, "with no focus set, keys follow the mouse");
    await xdotool(display.env, "mousemove", "10", "10");
    assert.deepEqual(await locate("keyboard"), { ok: true, target: eventLog() });
  } finally {
    await editor.stop();
  }
});

test("an action on a window outside the allowed apps is refused on the laptop, and nothing reaches it", async () => {
  await xdotool(display.env, "mousemove", "500", "500");
  const refused = await step({ type: "click", x: 300, y: 300 }, [{ app: "firefox" }]);
  assert.deepEqual(refused, { ok: false, error: "Xev is not one of the apps this bot may use", target: eventLog() });
  assert.deepEqual(await step({ type: "type", text: "x" }, []), { ok: false, error: "Xev is not one of the apps this bot may use", target: eventLog() });
  assert.deepEqual(await step({ type: "click", x: 300, y: 300 }, [{ app: "xev", title: "other" }]), { ...refused, error: "Xev is not one of the apps this bot may use" }, "a title rule narrows");
  assert.equal(xev.events("ButtonPress").length + xev.events("KeyPress").length, 0);

  const shot = ok(await step({ type: "screenshot" }, []));
  assert.equal(shot.target, null, "a screenshot touches no window, so it needs no allowed app");
  const clicked = ok(await step({ type: "click", x: 300, y: 300 }, [{ app: "xev", title: "event" }]));
  assert.deepEqual(clicked.target, eventLog());
  assert.equal(xev.events("ButtonPress").length, 1);
});

test("type_secret types the value, and a failure never echoes it", async () => {
  await xdotool(display.env, "mousemove", "500", "500");
  ok(await step({ type: "type_secret", text: "pw" }));
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(xev.events("KeyPress").map((e) => e.key), ["p", "w"]);
  const failing = createSteps({ ...desktop, act: async () => ({ ok: false as const, error: "xdotool failed: could not type pw" }) }, home);
  const result = await failing.handle({ type: "act", action: { type: "type_secret", text: "pw" }, allowed: ALL, approved: eventLog() }, new AbortController().signal);
  assert.deepEqual(result, { ok: false, error: "the secret could not be typed", target: eventLog() });
});

test("typed text is on no program's command line, so no other program can read it in the process list", async () => {
  await xdotool(display.env, "mousemove", "500", "500");
  const value = Array.from(randomBytes(120), (b) => String.fromCharCode(97 + (b % 26))).join(""); // found nowhere else
  const typing = step({ type: "type_secret", text: value });
  const showing: string[] = [];
  while (xev.events("KeyPress").length < 100) {
    for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
      try {
        const line = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
        if (line.includes(value.slice(0, 20))) showing.push(line);
      } catch {
        // the process exited while we looked
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  ok(await typing);
  assert.deepEqual(showing, []);
});

test("an action is refused when its window is no longer the one the owner approved, even if that app is allowed", async () => {
  await xdotool(display.env, "mousemove", "500", "500");
  const other = { ...eventLog(), title: "Other document" };
  const refused = await actStep({ type: "click", x: 300, y: 300 }, ALL, other);
  assert.deepEqual(refused, { ok: false, error: "the window changed after the owner approved this action", target: eventLog() });
  assert.deepEqual(await actStep({ type: "click", x: 300, y: 300 }, ALL, { ...eventLog(), id: "1" }), refused, "a window with the same title and app is another window");
  assert.deepEqual((await actStep({ type: "type_secret", text: "pw" }, ALL, other)).ok, false);
  assert.equal(xev.events("ButtonPress").length + xev.events("KeyPress").length, 0, "nothing reached the window");
  ok(await actStep({ type: "click", x: 300, y: 300 }, ALL, eventLog()));
});

test("a window title longer than the server accepts is cut to fit", async () => {
  const long = await startXev(display.env, "300x200+1500+100", "T".repeat(1500));
  try {
    const located = await locate({ x: Math.floor(1600 / 1.5), y: Math.floor(200 / 1.5) });
    assert.ok(located.ok);
    assert.equal(located.target?.title, "T".repeat(1000));
  } finally {
    await long.stop();
  }
});

/** A desktop whose backend runs `beforeCopy` after the search for never-capture windows and before each screen copy. */
function racingDesktop(beforeCopy: () => Promise<void>): Desktop {
  const backend = x11Backend(x, display.env);
  return createDesktop(
    {
      ...backend,
      async capture(size, blank, signal) {
        await beforeCopy();
        return backend.capture(size, blank, signal);
      },
    },
    { home },
  );
}

test("a never-capture window that opens between the window search and the screen copy is black in that screenshot", async () => {
  writeFileSync(neverCaptureFile(home), "Login\n");
  const inside = { x: Math.floor(1600 / 1.5), y: Math.floor(200 / 1.5) };
  let bank: Xev | undefined;
  const racing = racingDesktop(async () => {
    bank ??= await startXev(display.env, "300x200+1500+100", "My Bank - Login");
  });
  try {
    const { screenshot } = ok(await racing.act({ type: "screenshot" }, new AbortController().signal));
    const blank = await pixel(display.env, screenshot.data, inside.x, inside.y);
    assert.ok(blank.r < 30 && blank.g < 30 && blank.b < 30, `the window is painted black: ${JSON.stringify(blank)}`);
    assert.ok((await pixel(display.env, screenshot.data, 300, 300)).r > 200, "the rest of the screen still shows");
  } finally {
    await bank?.stop();
  }
});

test("a screenshot is refused when a never-capture window moves during every copy", async () => {
  writeFileSync(neverCaptureFile(home), "Login\n");
  const bank = await startXev(display.env, "300x200+100+100", "My Bank - Login");
  let copies = 0;
  const racing = racingDesktop(async () => {
    copies++;
    await xdotool(display.env, "windowmove", bank.id, String(100 + copies * 400), "100");
  });
  try {
    assert.deepEqual(await racing.act({ type: "screenshot" }, new AbortController().signal), { ok: false, error: PRIVATE_WINDOWS_MOVING });
    assert.equal(copies, 3, "it copied the screen three times before it gave up");
  } finally {
    await bank.stop();
  }
});

test("a never-capture line that matches only a window's instance name is refused, as it is blacked out", async () => {
  const vault = await startXev(display.env, "300x200+1500+100", "Notes", "Notes", "vaultapp");
  try {
    writeFileSync(neverCaptureFile(home), "vaultapp\n");
    const inside = { x: Math.floor(1600 / 1.5), y: Math.floor(200 / 1.5) };
    assert.deepEqual(await locate(inside), { ok: false, error: PRIVATE_WINDOW });
    assert.deepEqual(await actStep({ type: "click", ...inside }, [{ app: "notes" }], { id: vault.id, title: "Notes", class: "Notes", program: "" }), { ok: false, error: PRIVATE_WINDOW });
    assert.equal(vault.events("ButtonPress").length, 0);
  } finally {
    await vault.stop();
  }
});

test("while another program holds the keyboard, as an open menu does, keys are refused and nothing is typed", async () => {
  await xdotool(display.env, "mousemove", "500", "500");
  const grab = spawn("python3", [join(import.meta.dirname, "grab-keyboard.py")], { env: display.env, stdio: ["pipe", "pipe", "inherit"] });
  try {
    const [line] = (await once(grab.stdout!, "data")) as [Buffer];
    assert.equal(line.toString().trim(), "held");
    assert.deepEqual(await locate("keyboard"), { ok: false, error: KEYBOARD_HELD });
    assert.deepEqual(await actStep({ type: "type", text: "x" }, ALL, eventLog()), { ok: false, error: KEYBOARD_HELD });
    ok(await step({ type: "click", x: 300, y: 300 }));
  } finally {
    grab.stdin!.end();
    await once(grab, "exit");
  }
  assert.equal(xev.events("KeyPress").length, 0, "nothing was typed");
  assert.deepEqual(await locate("keyboard"), { ok: true, target: eventLog() }, "once it lets go, keys work again");
});
