import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hyprland,
  HyprlandError,
  imageSize,
  imageToLayout,
  layoutToImage,
  logicalSize,
  monitorAt,
  NotSandboxError,
  parseMonitors,
  type Exec,
  type Monitor,
} from "../hyprland.ts";

// Every subprocess is replaced, so these run on any platform. The same commands are run for real by
// docs/hyprland-proof/runbook.sh on the Hyprland PC.

const SANDBOX = "deorbital-sandbox";

const mon = (over: Partial<Monitor> & { name: string }): Monitor => ({ width: 1920, height: 1080, scale: 1, x: 0, y: 0, transform: 0, workspace: SANDBOX, focused: false, ...over });
// This PC: DP-4 turned a quarter, HDMI-A-3 to its right at x=1024 (the width DP-4 has after the turn).
const DP4 = mon({ name: "DP-4", width: 1280, height: 1024, transform: 1, focused: true });
const HDMI = mon({ name: "HDMI-A-3", width: 2560, height: 1080, x: 1024, workspace: "5" });

const toJson = (monitors: Monitor[]): string =>
  JSON.stringify(monitors.map((m) => ({ ...m, activeWorkspace: { id: 1, name: m.workspace } })));

interface Call { command: string; args: string[]; input?: string }
interface Desk { monitors: Monitor[]; cursor: { x: number; y: number }; window?: { class: string; workspace: string }; moveWorks: "lua" | "legacy" | "never"; shot: Buffer }

/** A desktop that answers like hyprctl, grim, wlrctl, wtype and wl-clipboard, and records every call. */
function fakeDesktop(over: Partial<Desk> = {}): { exec: Exec; calls: Call[]; desk: Desk } {
  const desk: Desk = { monitors: [DP4, HDMI], cursor: { x: 0, y: 0 }, window: { class: "wev", workspace: SANDBOX }, moveWorks: "lua", shot: png(1024, 1280), ...over };
  const calls: Call[] = [];
  const exec: Exec = async (command, args, input) => {
    calls.push({ command, args, input });
    const out = (s: string): Buffer => Buffer.from(s);
    const key = args.join(" ");
    if (command === "hyprctl" && key === "-j monitors") return out(toJson(desk.monitors));
    if (command === "hyprctl" && key === "-j activewindow") {
      return out(desk.window ? JSON.stringify({ class: desk.window.class, title: "t", at: [14, 64], size: [996, 1202], workspace: { name: desk.window.workspace } }) : "{}");
    }
    if (command === "hyprctl" && key === "cursorpos") return out(`${desk.cursor.x}, ${desk.cursor.y}`);
    if (command === "hyprctl" && args[0] === "dispatch") {
      const lua = /hl\.dsp\.cursor\.move\(\{ x = (-?\d+), y = (-?\d+) \}\)/.exec(args[1] ?? "");
      const legacy = args[1] === "movecursor" ? [undefined, args[2], args[3]] : undefined;
      if (lua && desk.moveWorks === "lua") desk.cursor = { x: Number(lua[1]), y: Number(lua[2]) };
      else if (legacy && desk.moveWorks === "legacy") desk.cursor = { x: Number(legacy[1]), y: Number(legacy[2]) };
      else if (desk.moveWorks !== "never") throw new HyprlandError("hyprctl failed: syntax error");
      return out("ok");
    }
    if (command === "grim") return desk.shot;
    if (command === "wl-paste") return out("clipboard test");
    return out("");
  };
  return { exec, calls, desk };
}

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(32);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function jpeg(width: number, height: number): Buffer {
  // SOI, an APP0 segment to skip, then SOF0 with the height and width.
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0)]);
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0, 0x00, 0x11, 0x08]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

const toolsUsed = (calls: Call[]): string[] => [...new Set(calls.map((c) => c.command))].sort();
const inputCalls = (calls: Call[]): Call[] => calls.filter((c) => c.command === "wlrctl" || c.command === "wtype");

// ---- the pixel to pointer maths

test("logical size is the mode divided by the scale, with width and height swapped for a quarter turn", () => {
  assert.deepEqual(logicalSize({ width: 2560, height: 1080, scale: 1, transform: 0 }), { width: 2560, height: 1080 });
  assert.deepEqual(logicalSize(DP4), { width: 1024, height: 1280 }, "DP-4 on this PC: 1280x1024 turned 90 degrees");
  assert.deepEqual(logicalSize({ width: 1280, height: 1024, scale: 1, transform: 3 }), { width: 1024, height: 1280 });
  assert.deepEqual(logicalSize({ width: 1280, height: 1024, scale: 1, transform: 2 }), { width: 1280, height: 1024 }, "180 degrees does not swap");
  assert.deepEqual(logicalSize({ width: 1280, height: 1024, scale: 1, transform: 5 }), { width: 1024, height: 1280 }, "flipped and turned still swaps");
});

test("fractional scales: 1.25 and 1.5 give the layout size grim -s 1 produces, rounded", () => {
  assert.deepEqual(logicalSize({ width: 2560, height: 1440, scale: 1.25, transform: 0 }), { width: 2048, height: 1152 });
  assert.deepEqual(logicalSize({ width: 2560, height: 1600, scale: 1.5, transform: 0 }), { width: 1707, height: 1067 });
  assert.deepEqual(logicalSize({ width: 2560, height: 1600, scale: 2, transform: 0 }), { width: 1280, height: 800 });
  assert.deepEqual(logicalSize({ width: 2560, height: 1600, scale: 1.5, transform: 1 }), { width: 1067, height: 1707 });
});

test("an image pixel is the monitor's position plus the pixel, at scale 1 and at a fractional scale", () => {
  assert.deepEqual(imageToLayout(DP4, 500, 400), { x: 500, y: 400 });
  assert.deepEqual(imageToLayout(HDMI, 0, 0), { x: 1024, y: 0 }, "the second monitor starts where the first one's layout width ends");
  assert.deepEqual(imageToLayout(HDMI, 2559, 1079), { x: 3583, y: 1079 });
  const scaled = mon({ name: "eDP-1", width: 2560, height: 1600, scale: 1.5, x: 0 });
  assert.deepEqual(imageToLayout(scaled, 1706, 1066), { x: 1706, y: 1066 }, "the last pixel of a 1707x1067 image");
  assert.throws(() => imageToLayout(scaled, 1707, 0), /outside the 1707x1067 image/);
  const right = mon({ name: "DP-2", width: 1920, height: 1080, scale: 1.25, x: 1707, y: 100 });
  assert.deepEqual(imageToLayout(right, 100, 50), { x: 1807, y: 150 }, "the position is already in layout pixels, so it is added without scaling");
});

test("pixels outside the image or not whole numbers are refused", () => {
  assert.throws(() => imageToLayout(DP4, 1024, 0), HyprlandError);
  assert.throws(() => imageToLayout(DP4, -1, 0), HyprlandError);
  assert.throws(() => imageToLayout(DP4, 0, 1280), HyprlandError);
  assert.throws(() => imageToLayout(DP4, 1.5, 0), HyprlandError);
  assert.throws(() => imageToLayout(DP4, Number.NaN, 0), HyprlandError);
});

test("layout points map back to the monitor they are on, and to none outside every monitor", () => {
  const all = [DP4, HDMI];
  assert.equal(monitorAt(all, { x: 1023, y: 10 })?.name, "DP-4");
  assert.equal(monitorAt(all, { x: 1024, y: 10 })?.name, "HDMI-A-3");
  assert.equal(monitorAt(all, { x: 0, y: 1279 })?.name, "DP-4");
  assert.equal(monitorAt(all, { x: 2000, y: 1080 }), undefined, "below the shorter monitor");
  assert.deepEqual(layoutToImage(HDMI, { x: 1524, y: 400 }), { x: 500, y: 400 });
  assert.equal(layoutToImage(DP4, { x: 1524, y: 400 }), undefined);
});

test("monitors are read from hyprctl's JSON", () => {
  const [a, b] = parseMonitors(toJson([DP4, HDMI]));
  assert.deepEqual({ name: a!.name, width: a!.width, height: a!.height, scale: a!.scale, transform: a!.transform, workspace: a!.workspace, focused: a!.focused }, { name: "DP-4", width: 1280, height: 1024, scale: 1, transform: 1, workspace: SANDBOX, focused: true });
  assert.equal(b!.x, 1024);
  assert.throws(() => parseMonitors("{}"), HyprlandError);
});

test("image size comes from the PNG or JPEG header", () => {
  assert.deepEqual(imageSize(png(1024, 1280)), { width: 1024, height: 1280 });
  assert.deepEqual(imageSize(jpeg(2560, 1080)), { width: 2560, height: 1080 });
  assert.throws(() => imageSize(Buffer.from("not an image")), /PNG or JPEG/);
});

// ---- the commands

test("a screenshot is grim -s 1 of the one monitor, as JPEG, and its size is checked against the layout size", async () => {
  const { exec, calls } = fakeDesktop({ shot: jpeg(1024, 1280) });
  const shot = await hyprland(exec, SANDBOX).screenshot("DP-4");
  assert.deepEqual(shot.size, { width: 1024, height: 1280 });
  const grim = calls.find((c) => c.command === "grim")!;
  assert.deepEqual(grim.args, ["-s", "1", "-o", "DP-4", "-t", "jpeg", "-q", "80", "-"]);
});

test("a screenshot whose size is not the monitor's layout size is refused, so a wrong scale cannot move the pointer to the wrong pixel", async () => {
  const { exec } = fakeDesktop({ shot: jpeg(1280, 1024) }); // the unrotated mode size
  await assert.rejects(hyprland(exec, SANDBOX).screenshot("DP-4"), /layout size is 1024x1280/);
});

test("a fractional-scale screenshot may differ from the rounded layout size by one pixel, and no more", async () => {
  const scaled = mon({ name: "eDP-1", width: 2560, height: 1600, scale: 1.5 });
  await hyprland(fakeDesktop({ monitors: [scaled], shot: jpeg(1706, 1067) }).exec, SANDBOX).screenshot("eDP-1");
  await assert.rejects(hyprland(fakeDesktop({ monitors: [scaled], shot: jpeg(2560, 1600) }).exec, SANDBOX).screenshot("eDP-1"), HyprlandError);
});

test("no screenshot of a monitor that is not showing the sandbox workspace, and grim is never run", async () => {
  const { exec, calls } = fakeDesktop();
  await assert.rejects(hyprland(exec, SANDBOX).screenshot("HDMI-A-3"), NotSandboxError);
  await assert.rejects(hyprland(exec, SANDBOX).screenshot("DP-9"), NotSandboxError);
  assert.equal(calls.some((c) => c.command === "grim"), false);
});

test("move sends the Lua cursor dispatcher with the layout point and reads the pointer back", async () => {
  const { exec, calls } = fakeDesktop();
  const at = await hyprland(exec, SANDBOX).move("DP-4", 500, 400);
  assert.deepEqual(at, { x: 500, y: 400 });
  assert.deepEqual(calls.find((c) => c.args[0] === "dispatch")!.args, ["dispatch", "hl.dsp.cursor.move({ x = 500, y = 400 })"]);
});

test("move falls back to the old `dispatch movecursor X Y` on a Hyprland without Lua", async () => {
  const { exec, calls } = fakeDesktop({ moveWorks: "legacy" });
  assert.deepEqual(await hyprland(exec, SANDBOX).move("DP-4", 12, 34), { x: 12, y: 34 });
  assert.deepEqual(calls.filter((c) => c.args[0] === "dispatch").map((c) => c.args.slice(1)), [["hl.dsp.cursor.move({ x = 12, y = 34 })"], ["movecursor", "12", "34"]]);
});

test("move fails when neither form works, and when the pointer did not land where it was sent", async () => {
  await assert.rejects(hyprland(fakeDesktop({ moveWorks: "never" }).exec, SANDBOX).move("DP-4", 5, 5), /pointer is at 0,0, not 5,5/);
  const broken = fakeDesktop();
  const exec: Exec = async (c, a, i) => {
    if (c === "hyprctl" && a[0] === "dispatch") throw new HyprlandError("nope");
    return broken.exec(c, a, i);
  };
  await assert.rejects(hyprland(exec, SANDBOX).move("DP-4", 5, 5), HyprlandError);
});

test("move to the second monitor adds its offset", async () => {
  const { exec, desk } = fakeDesktop({ monitors: [DP4, { ...HDMI, workspace: SANDBOX }] });
  assert.deepEqual(await hyprland(exec, SANDBOX).move("HDMI-A-3", 500, 400), { x: 1524, y: 400 });
  assert.deepEqual(desk.cursor, { x: 1524, y: 400 });
});

test("move is refused off the sandbox workspace and sends nothing to the pointer", async () => {
  const { exec, calls } = fakeDesktop();
  await assert.rejects(hyprland(exec, SANDBOX).move("HDMI-A-3", 1, 1), NotSandboxError);
  assert.equal(calls.some((c) => c.args[0] === "dispatch"), false);
});

test("click and scroll use wlrctl, only while the pointer is on a monitor showing the sandbox", async () => {
  const ok = fakeDesktop({ cursor: { x: 500, y: 400 } });
  const h = hyprland(ok.exec, SANDBOX);
  await h.click();
  await h.click("right");
  await h.scroll("down", 3);
  await h.scroll("up", 2);
  await h.scroll("right", 1);
  assert.deepEqual(inputCalls(ok.calls).map((c) => c.args), [["pointer", "click", "left"], ["pointer", "click", "right"], ["pointer", "scroll", "3", "0"], ["pointer", "scroll", "-2", "0"], ["pointer", "scroll", "0", "1"]]);

  const off = fakeDesktop({ cursor: { x: 1524, y: 400 } }); // on HDMI-A-3, which shows workspace 5
  await assert.rejects(hyprland(off.exec, SANDBOX).click(), NotSandboxError);
  await assert.rejects(hyprland(off.exec, SANDBOX).scroll("down", 1), NotSandboxError);
  assert.deepEqual(inputCalls(off.calls), []);

  const nowhere = fakeDesktop({ cursor: { x: 9000, y: 9000 } });
  await assert.rejects(hyprland(nowhere.exec, SANDBOX).click(), NotSandboxError);
  assert.deepEqual(inputCalls(nowhere.calls), []);
});

test("click and scroll refuse what is not a button or a direction, or a silly amount", async () => {
  const { exec, calls } = fakeDesktop({ cursor: { x: 5, y: 5 } });
  const h = hyprland(exec, SANDBOX);
  await assert.rejects(h.click("back" as never), HyprlandError);
  await assert.rejects(h.scroll("sideways" as never, 1), HyprlandError);
  await assert.rejects(h.scroll("down", 0), HyprlandError);
  await assert.rejects(h.scroll("down", 101), HyprlandError);
  await assert.rejects(h.scroll("down", 1.5), HyprlandError);
  assert.deepEqual(inputCalls(calls), []);
});

test("typing is wtype with the text after --, and a line break stays a line break for wtype to press as Return", async () => {
  const { exec, calls } = fakeDesktop();
  const h = hyprland(exec, SANDBOX);
  await h.type("hello from wtype");
  await h.type("line1\r\nline2\rline3\n");
  await h.type("-dash first");
  assert.deepEqual(inputCalls(calls).map((c) => c.args), [["--", "hello from wtype"], ["--", "line1\nline2\nline3\n"], ["--", "-dash first"]]);
});

test("typing is refused when the focused monitor or the focused window is not in the sandbox, and wtype is never run", async () => {
  const otherMonitor = fakeDesktop({ monitors: [{ ...DP4, workspace: "14" }, HDMI] });
  await assert.rejects(hyprland(otherMonitor.exec, SANDBOX).type("x"), NotSandboxError);
  const otherWindow = fakeDesktop({ window: { class: "kitty", workspace: "1" } });
  await assert.rejects(hyprland(otherWindow.exec, SANDBOX).type("x"), /focused window is on workspace 1/);
  await assert.rejects(hyprland(otherWindow.exec, SANDBOX).key("Return"), NotSandboxError);
  const noWindow = fakeDesktop({ window: undefined });
  await assert.rejects(hyprland(noWindow.exec, SANDBOX).type("x"), /no window has focus/);
  const noFocus = fakeDesktop({ monitors: [{ ...DP4, focused: false }, HDMI] });
  await assert.rejects(hyprland(noFocus.exec, SANDBOX).type("x"), NotSandboxError);
  for (const d of [otherMonitor, otherWindow, noWindow, noFocus]) assert.deepEqual(inputCalls(d.calls), []);
});

test("key presses are one plain key name; combinations and odd names never reach wtype", async () => {
  const { exec, calls } = fakeDesktop();
  const h = hyprland(exec, SANDBOX);
  await h.key("Return");
  await h.key("Escape");
  await h.key("Left");
  for (const bad of ["ctrl+s", "-M", "Return -M logo", "", "a b", "1", "Super_L;rm"]) await assert.rejects(h.key(bad), HyprlandError, bad);
  assert.deepEqual(inputCalls(calls).map((c) => c.args), [["-k", "Return"], ["-k", "Escape"], ["-k", "Left"]]);
});

test("the window and the clipboard", async () => {
  const { exec, calls } = fakeDesktop();
  const h = hyprland(exec, SANDBOX);
  assert.deepEqual(await h.activeWindow(), { class: "wev", title: "t", at: { x: 14, y: 64 }, size: { width: 996, height: 1202 }, workspace: SANDBOX });
  await h.copy("clipboard test");
  assert.equal(await h.paste(), "clipboard test");
  assert.deepEqual(calls.find((c) => c.command === "wl-copy")!.args, ["--", "clipboard test"]);
  assert.equal(await hyprland(fakeDesktop({ window: undefined }).exec, SANDBOX).activeWindow(), undefined);
});

test("only hyprctl, grim, wlrctl, wtype, wl-copy and wl-paste are ever run: no ydotool, no uinput, no shell, no run_command", async () => {
  const { exec, calls } = fakeDesktop({ cursor: { x: 5, y: 5 } });
  const h = hyprland(exec, SANDBOX);
  await h.screenshot("DP-4").catch(() => {});
  await h.move("DP-4", 5, 5);
  await h.click();
  await h.scroll("down", 1);
  await h.type("a\nb");
  await h.key("Tab");
  await h.copy("x");
  await h.paste();
  await h.activeWindow();
  assert.deepEqual(toolsUsed(calls), ["grim", "hyprctl", "wl-copy", "wl-paste", "wlrctl", "wtype"]);
  assert.equal(calls.some((c) => c.args.some((a) => /ydotool|uinput|run_command/.test(a))), false);
});
