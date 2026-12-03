import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hyprland,
  HyprlandError,
  imageSize,
  imageToLayout,
  KeyboardMovedError,
  layoutToImage,
  LayerError,
  logicalSize,
  MonitorChangedError,
  monitorAt,
  NotSandboxError,
  panelAt,
  parseClients,
  parseLayers,
  parseMonitors,
  realExec,
  rectOnMonitor,
  sandboxRefusal,
  topWindowAt,
  TYPE_CHUNK,
  unknownLayers,
  usable,
  visibleOn,
  type Monitor,
} from "../hyprland.ts";
import { client, fakeDesktop, inputCalls, jpeg, monitor, SANDBOX, toolsUsed, type Desk, type FClient } from "./hypr-fake.ts";

// Every subprocess is replaced, so these run on any platform. The same commands are run for real by
// docs/hyprland-proof/runbook.sh on a Hyprland desktop.

const W1 = "0x1000";

/** One monitor showing the sandbox with one focused window, a bar and a notification canvas that the owner allowed. */
function standard(over: Partial<Desk> = {}) {
  return fakeDesktop({
    monitors: [monitor({ name: "M1", focused: true })],
    clients: [client({ address: W1, at: [100, 100], size: [800, 600], class: "editor" })],
    active: W1,
    layers: [
      { monitor: "M1", level: 2, namespace: "bar", x: 0, y: 0, w: 1920, h: 40 },
      { monitor: "M1", level: 3, namespace: "notify", x: 0, y: 0, w: 1920, h: 1080 },
    ],
    ...over,
  });
}
const ALLOWED = ["bar", "notify"];
const mine = (d: ReturnType<typeof standard>, allowed: readonly string[] | undefined = ALLOWED) => hyprland(d.exec, SANDBOX, allowed);

const mon = (over: Partial<Monitor> & { name: string }): Monitor => ({ id: 0, width: 1920, height: 1080, scale: 1, x: 0, y: 0, transform: 0, workspace: SANDBOX, special: "", focused: false, disabled: false, mirrored: false, ...over });
// A rotated monitor with a wide one to its right, at the x its turned width gives. This is the layout of the machine the
// client was first tried on, kept as one example among the many layouts that hyprland-backend.test.ts goes through.
const TALL = mon({ name: "M1", width: 1280, height: 1024, transform: 1, focused: true });
const WIDE = mon({ name: "M2", id: 1, width: 2560, height: 1080, x: 1024, workspace: "5" });

// ---- the pixel to pointer maths

test("logical size is the mode divided by the scale, with width and height swapped for a quarter turn", () => {
  assert.deepEqual(logicalSize({ width: 2560, height: 1080, scale: 1, transform: 0 }), { width: 2560, height: 1080 });
  assert.deepEqual(logicalSize(TALL), { width: 1024, height: 1280 });
  assert.deepEqual(logicalSize({ width: 1280, height: 1024, scale: 1, transform: 3 }), { width: 1024, height: 1280 });
  assert.deepEqual(logicalSize({ width: 1280, height: 1024, scale: 1, transform: 2 }), { width: 1280, height: 1024 }, "180 degrees does not swap");
  assert.deepEqual(logicalSize({ width: 1280, height: 1024, scale: 1, transform: 5 }), { width: 1024, height: 1280 }, "flipped and turned still swaps");
});

test("every transform from 0 to 7 swaps width and height exactly for 1, 3, 5 and 7", () => {
  for (let transform = 0; transform < 8; transform++) {
    const size = logicalSize({ width: 1600, height: 900, scale: 1, transform });
    assert.deepEqual(size, transform % 2 === 1 ? { width: 900, height: 1600 } : { width: 1600, height: 900 }, `transform ${transform}`);
  }
});

test("fractional scales give the layout size grim -s 1 produces, rounded", () => {
  assert.deepEqual(logicalSize({ width: 2560, height: 1440, scale: 1.25, transform: 0 }), { width: 2048, height: 1152 });
  assert.deepEqual(logicalSize({ width: 2560, height: 1600, scale: 1.5, transform: 0 }), { width: 1707, height: 1067 });
  assert.deepEqual(logicalSize({ width: 2560, height: 1600, scale: 2, transform: 0 }), { width: 1280, height: 800 });
  assert.deepEqual(logicalSize({ width: 2560, height: 1600, scale: 5 / 3, transform: 0 }), { width: 1536, height: 960 });
  assert.deepEqual(logicalSize({ width: 2560, height: 1600, scale: 1.5, transform: 1 }), { width: 1067, height: 1707 });
});

test("an image pixel is the monitor's position plus the pixel, at any scale and at a negative position", () => {
  assert.deepEqual(imageToLayout(TALL, 500, 400), { x: 500, y: 400 });
  assert.deepEqual(imageToLayout(WIDE, 0, 0), { x: 1024, y: 0 }, "the second monitor starts where the first one's layout width ends");
  assert.deepEqual(imageToLayout(WIDE, 2559, 1079), { x: 3583, y: 1079 });
  const scaled = mon({ name: "S", width: 2560, height: 1600, scale: 1.5 });
  assert.deepEqual(imageToLayout(scaled, 1706, 1066), { x: 1706, y: 1066 }, "the last pixel of a 1707x1067 image");
  assert.throws(() => imageToLayout(scaled, 1707, 0), /outside the 1707x1067 image/);
  const right = mon({ name: "R", scale: 1.25, x: 1707, y: 100 });
  assert.deepEqual(imageToLayout(right, 100, 50), { x: 1807, y: 150 }, "the position is already in layout pixels, so it is added without scaling");
  const left = mon({ name: "L", x: -1920, y: -300 });
  assert.deepEqual(imageToLayout(left, 0, 0), { x: -1920, y: -300 });
  assert.deepEqual(imageToLayout(left, 1919, 1079), { x: -1, y: 779 });
  assert.deepEqual(layoutToImage(left, { x: -1, y: 779 }), { x: 1919, y: 1079 });
});

test("pixels outside the image or not whole numbers are refused", () => {
  assert.throws(() => imageToLayout(TALL, 1024, 0), HyprlandError);
  assert.throws(() => imageToLayout(TALL, -1, 0), HyprlandError);
  assert.throws(() => imageToLayout(TALL, 0, 1280), HyprlandError);
  assert.throws(() => imageToLayout(TALL, 1.5, 0), HyprlandError);
  assert.throws(() => imageToLayout(TALL, Number.NaN, 0), HyprlandError);
});

test("layout points map back to the monitor they are on, and to none outside every monitor", () => {
  const all = [TALL, WIDE];
  assert.equal(monitorAt(all, { x: 1023, y: 10 })?.name, "M1");
  assert.equal(monitorAt(all, { x: 1024, y: 10 })?.name, "M2");
  assert.equal(monitorAt(all, { x: 0, y: 1279 })?.name, "M1");
  assert.equal(monitorAt(all, { x: 2000, y: 1080 }), undefined, "below the shorter monitor");
  assert.equal(layoutToImage(TALL, { x: 1524, y: 400 }), undefined);
});

// ---- reading what hyprctl says

test("monitors are read from hyprctl's JSON, with the scratchpad, the id, and disabled and mirrored ones marked", () => {
  const [a, b] = parseMonitors(JSON.stringify([
    { id: 0, name: "A", width: 1920, height: 1080, scale: 1.25, x: -5, y: 6, transform: 3, activeWorkspace: { id: 1, name: "one" }, specialWorkspace: { id: -98, name: "special:pad" }, focused: true, disabled: false, mirrorOf: "none" },
    { id: 1, name: "B", width: 1920, height: 1080, scale: 1, x: 0, y: 0, transform: 0, activeWorkspace: { id: 2, name: "two" }, specialWorkspace: { id: 0, name: "" }, focused: false, disabled: true, mirrorOf: "A" },
  ]));
  assert.deepEqual(a, { id: 0, name: "A", width: 1920, height: 1080, scale: 1.25, x: -5, y: 6, transform: 3, workspace: "one", special: "special:pad", focused: true, disabled: false, mirrored: false });
  assert.equal(b!.special, "");
  assert.equal(b!.disabled, true);
  assert.equal(b!.mirrored, true);
  assert.deepEqual(usable([a!, b!]).map((m) => m.name), ["A"]);
  assert.throws(() => parseMonitors("{}"), HyprlandError);
  assert.throws(() => parseMonitors("not json"), HyprlandError);
  assert.throws(() => parseMonitors(JSON.stringify([{ name: "A", width: "wide" }])), HyprlandError, "a size that is not a number is not guessed");
});

test("windows are read with their address, workspace, monitor and stacking, and one without a position is refused", () => {
  const [w] = parseClients(JSON.stringify([{ address: W1, mapped: true, hidden: false, at: [100, 100], size: [800, 600], workspace: { id: 1, name: SANDBOX }, floating: true, monitor: 0, class: "editor", title: "t", initialClass: "editor", initialTitle: "i", pid: 7, pinned: false, fullscreen: 0, focusHistoryID: 3 }]));
  assert.deepEqual(w, { address: W1, class: "editor", title: "t", initialClass: "editor", initialTitle: "i", pid: 7, at: { x: 100, y: 100 }, size: { width: 800, height: 600 }, workspace: SANDBOX, monitor: 0, floating: true, pinned: false, fullscreen: 0, focusHistoryId: 3, mapped: true, hidden: false });
  assert.throws(() => parseClients(JSON.stringify([{ address: W1 }])), HyprlandError);
  assert.throws(() => parseClients("{}"), HyprlandError);
});

test("layers are read per monitor and level, and a shape this client does not know is refused", () => {
  const layers = parseLayers(
    JSON.stringify({ M1: { levels: { "0": [{ x: 0, y: 0, w: 10, h: 10, namespace: "wall" }], "2": [{ x: 1, y: 2, w: 30, h: 40, namespace: "bar" }], "3": [] } } }),
  );
  assert.deepEqual(layers, [
    { namespace: "wall", level: 0, monitor: "M1", at: { x: 0, y: 0 }, size: { width: 10, height: 10 } },
    { namespace: "bar", level: 2, monitor: "M1", at: { x: 1, y: 2 }, size: { width: 30, height: 40 } },
  ]);
  assert.throws(() => parseLayers("[]"), HyprlandError);
  assert.throws(() => parseLayers(JSON.stringify({ M1: {} })), HyprlandError);
  assert.throws(() => parseLayers(JSON.stringify({ M1: { levels: { "2": "x" } } })), HyprlandError);
});

test("unknown layers are the top and overlay ones off the owner's list, and with no list every one of them is unknown", () => {
  const all = parseLayers(JSON.stringify({ M1: { levels: { "0": [{ x: 0, y: 0, w: 1, h: 1, namespace: "wall" }], "1": [{ x: 0, y: 0, w: 1, h: 1, namespace: "widget" }], "2": [{ x: 0, y: 0, w: 1, h: 1, namespace: "bar" }], "3": [{ x: 0, y: 0, w: 1, h: 1, namespace: "menu" }] } } }));
  assert.deepEqual(unknownLayers(all, ["bar"]).map((l) => l.namespace), ["menu"]);
  assert.deepEqual(unknownLayers(all, []).map((l) => l.namespace), ["bar", "menu"], "background and bottom layers cannot take the keyboard");
  assert.deepEqual(unknownLayers(all, undefined).map((l) => l.namespace), ["bar", "menu"]);
});

test("a panel smaller than the monitor takes a click for itself, and a canvas as big as the monitor does not", () => {
  const m = mon({ name: "M1" });
  const layers = parseLayers(JSON.stringify({ M1: { levels: { "2": [{ x: 0, y: 0, w: 1920, h: 40, namespace: "bar" }], "3": [{ x: 0, y: 0, w: 1920, h: 1080, namespace: "notify" }] } } }));
  assert.equal(panelAt(layers, m, { x: 500, y: 20 })?.namespace, "bar");
  assert.equal(panelAt(layers, m, { x: 500, y: 500 }), undefined);
  assert.equal(panelAt(layers, m, { x: 500, y: 40 }), undefined, "the row just below the bar");
});

test("the window on top at a point is the fullscreen one, then the floating one, then the tiled one that was focused last", () => {
  const w = (over: Partial<FClient> & { address: string }) => parseClients(JSON.stringify([{ at: [0, 0], size: [100, 100], workspace: { id: 1, name: SANDBOX }, monitor: 0, class: "c", title: "t", ...over }]))[0]!;
  const tiledOld = w({ address: "0xa", focusHistoryID: 5 });
  const tiledNew = w({ address: "0xb", focusHistoryID: 1 });
  const floating = w({ address: "0xc", floating: true, focusHistoryID: 9 });
  const fullscreen = w({ address: "0xd", fullscreen: 2, focusHistoryID: 9 });
  assert.equal(topWindowAt([tiledOld, tiledNew], { x: 5, y: 5 })?.address, "0xb");
  assert.equal(topWindowAt([tiledOld, tiledNew, floating], { x: 5, y: 5 })?.address, "0xc");
  assert.equal(topWindowAt([tiledOld, floating, fullscreen], { x: 5, y: 5 })?.address, "0xd");
  assert.equal(topWindowAt([tiledOld], { x: 100, y: 5 }), undefined, "the right edge is outside");
});

test("visible windows are mapped, not hidden, on a workspace that is showing or pinned, and on the monitor by where they are; their rectangles are cut to it", () => {
  const m = mon({ id: 0, name: "M1", x: -500, y: 0, width: 1000, height: 600 });
  const list = parseClients(
    JSON.stringify([
      { address: "0x1", at: [-600, 10], size: [300, 100], workspace: { id: 1, name: SANDBOX }, monitor: 0, class: "a", title: "" },
      { address: "0x2", at: [0, 0], size: [10, 10], workspace: { id: 2, name: "other" }, monitor: 0, class: "b", title: "" },
      { address: "0x3", at: [0, 0], size: [10, 10], workspace: { id: 2, name: "other" }, monitor: 0, pinned: true, class: "c", title: "" },
      { address: "0x4", at: [0, 0], size: [10, 10], workspace: { id: 1, name: SANDBOX }, monitor: 0, hidden: true, class: "d", title: "" },
      { address: "0x5", at: [0, 0], size: [10, 10], workspace: { id: 1, name: SANDBOX }, monitor: 1, class: "e", title: "" },
    ]),
  );
  // 0x2 is on a workspace that shows nowhere, 0x4 is hidden, and 0x5 reports another monitor but sits on this one.
  assert.deepEqual(visibleOn(m, list).map((c) => c.address), ["0x1", "0x3", "0x5"]);
  assert.deepEqual(rectOnMonitor(m, { x: -600, y: 10 }, { width: 300, height: 100 }), { x: 0, y: 10, width: 200, height: 100 }, "100 pixels hang off the left edge");
  assert.equal(rectOnMonitor(m, { x: 600, y: 10 }, { width: 50, height: 10 }), undefined, "wholly off the monitor");
});

test("a window dragged half onto a monitor is found by where it is, even though it reports the other monitor's id", () => {
  const left = mon({ id: 0, name: "L", x: 0, width: 1000, height: 600, workspace: "5", focused: false });
  const right = mon({ id: 1, name: "R", x: 1000, width: 1000, height: 600, workspace: SANDBOX, focused: true });
  const list = parseClients(
    JSON.stringify([
      { address: "0x1", at: [900, 100], size: [300, 200], workspace: { id: 5, name: "5" }, monitor: 0, floating: true, class: "bank", title: "t" }, // centre on L, 200 px on R
      { address: "0x2", at: [100, 100], size: [200, 200], workspace: { id: 5, name: "5" }, monitor: 0, class: "far", title: "t" },
      { address: "0x3", at: [900, 100], size: [300, 200], workspace: { id: 7, name: "7" }, monitor: 0, class: "hidden-ws", title: "t" },
    ]),
  );
  assert.deepEqual(visibleOn(right, list, [left, right]).map((c) => c.address), ["0x1"], "the straddler, not the far window nor the one on a workspace that shows nowhere");
  assert.deepEqual(rectOnMonitor(right, list[0]!.at, list[0]!.size), { x: 0, y: 100, width: 200, height: 200 });
  assert.deepEqual(visibleOn(right, list).map((c) => c.address), [], "with only the right monitor known, workspace 5 shows nowhere");
});

test("a scratchpad that is showing on some monitor makes its windows visible there", () => {
  const m = mon({ id: 0, name: "M", special: "special:pad" });
  const [c] = parseClients(JSON.stringify([{ address: "0x1", at: [0, 0], size: [10, 10], workspace: { name: "special:pad" }, monitor: 0, class: "p", title: "" }]));
  assert.equal(visibleOn(m, [c!], [m]).length, 1);
  assert.equal(visibleOn(mon({ id: 0, name: "M" }), [c!], [mon({ id: 0, name: "M" })]).length, 0);
});

test("only a fullscreen window is on top of a floating one; a maximized one is not", () => {
  const w = (over: Partial<FClient> & { address: string }) => parseClients(JSON.stringify([{ at: [0, 0], size: [100, 100], workspace: { id: 1, name: SANDBOX }, monitor: 0, class: "c", title: "t", ...over }]))[0]!;
  const maximized = w({ address: "0xa", fullscreen: 1, focusHistoryID: 1 });
  const dialog = w({ address: "0xb", floating: true, focusHistoryID: 5 });
  const fullscreen = w({ address: "0xc", fullscreen: 2, focusHistoryID: 9 });
  assert.equal(topWindowAt([maximized, dialog], { x: 5, y: 5 })?.address, "0xb");
  assert.equal(topWindowAt([maximized, dialog, fullscreen], { x: 5, y: 5 })?.address, "0xc");
});

test("a named workspace has no numeric id in hyprctl's JSON, and its windows are still the visible ones on its monitor", () => {
  const [m] = parseMonitors(JSON.stringify([{ id: 0, name: "M1", width: 1920, height: 1080, scale: 1, x: 0, y: 0, transform: 0, activeWorkspace: { name: SANDBOX }, specialWorkspace: { id: 0, name: "" }, focused: true }]));
  const list = parseClients(JSON.stringify([
    { address: "0x1", at: [0, 0], size: [10, 10], workspace: { name: SANDBOX }, monitor: 0, class: "a", title: "" },
    { address: "0x2", at: [0, 0], size: [10, 10], workspace: { id: 3, name: "3" }, monitor: 0, class: "b", title: "" },
  ]));
  assert.deepEqual(visibleOn(m!, list).map((c) => c.address), ["0x1"]);
});

test("image size comes from the PNG or JPEG header", () => {
  const png = Buffer.alloc(32);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(1024, 16);
  png.writeUInt32BE(1280, 20);
  assert.deepEqual(imageSize(png), { width: 1024, height: 1280 });
  assert.deepEqual(imageSize(jpeg(2560, 1080)), { width: 2560, height: 1080 });
  assert.throws(() => imageSize(Buffer.from("not an image")), /PNG or JPEG/);
});

test("the sandbox refusal names why: no monitor, switched off, a mirror, a scratchpad, or another workspace", () => {
  assert.equal(sandboxRefusal(mon({ name: "A" }), SANDBOX), undefined);
  assert.match(sandboxRefusal(undefined, SANDBOX)!, /not there/);
  assert.match(sandboxRefusal(mon({ name: "A", disabled: true }), SANDBOX)!, /switched off/);
  assert.match(sandboxRefusal(mon({ name: "A", mirrored: true }), SANDBOX)!, /mirrors/);
  assert.match(sandboxRefusal(mon({ name: "A", special: "special:pad" }), SANDBOX)!, /scratchpad/);
  assert.match(sandboxRefusal(mon({ name: "A", workspace: "3" }), SANDBOX)!, /workspace 3, not the sandbox workspace/);
});

// ---- screenshots

test("a screenshot is grim -s 1 of the one monitor, as JPEG, and its size is checked against the layout size", async () => {
  const d = standard({ monitors: [monitor({ name: "M1", width: 1280, height: 1024, transform: 1, focused: true })] });
  const shot = await mine(d).screenshot("M1");
  assert.deepEqual(shot.size, { width: 1024, height: 1280 });
  assert.deepEqual(d.calls.find((c) => c.command === "grim")!.args, ["-s", "1", "-o", "M1", "-t", "jpeg", "-q", "80", "-"]);
});

test("a screenshot whose size is not the monitor's layout size is refused, so a wrong scale cannot move the pointer to the wrong pixel", async () => {
  const d = standard({ monitors: [monitor({ name: "M1", width: 1280, height: 1024, transform: 1, focused: true })], grimSize: { width: 1280, height: 1024 } });
  await assert.rejects(mine(d).screenshot("M1"), /layout size is 1024x1280/);
  await assert.rejects(mine(d).grab("M1"), /layout size is 1024x1280/);
});

test("a fractional-scale screenshot may differ from the rounded layout size by one pixel, and no more", async () => {
  const scaled = monitor({ name: "S", width: 2560, height: 1600, scale: 1.5, focused: true });
  await mine(standard({ monitors: [scaled], grimSize: { width: 1706, height: 1067 } })).screenshot("S");
  await assert.rejects(mine(standard({ monitors: [scaled], grimSize: { width: 2560, height: 1600 } })).screenshot("S"), HyprlandError);
  await assert.rejects(mine(standard({ monitors: [scaled], grimSize: { width: 1709, height: 1067 } })).grab("S"), HyprlandError);
});

test("no screenshot of a monitor that is not showing the sandbox, with a scratchpad over it, or that is not there, and grim is never run", async () => {
  const other = standard({ monitors: [monitor({ name: "M1", workspace: { id: 5, name: "5" }, focused: true })] });
  await assert.rejects(mine(other).screenshot("M1"), NotSandboxError);
  await assert.rejects(mine(other).grab("M1"), NotSandboxError);
  const pad = standard({ monitors: [monitor({ name: "M1", special: "special:pad", focused: true })] });
  await assert.rejects(mine(pad).screenshot("M1"), /scratchpad/);
  await assert.rejects(mine(standard()).screenshot("DP-9"), NotSandboxError);
  for (const d of [other, pad]) assert.equal(d.calls.some((c) => c.command === "grim"), false);
});

test("a copy of the monitor is thrown away when the sandbox was switched off the monitor while grim was copying", async () => {
  const d = standard();
  d.desk.hook = (call, _i, desk) => {
    if (call.command === "grim") desk.monitors[0]!.workspace = { id: 9, name: "9" };
  };
  // the hook fires as grim starts, so the read after the copy sees the other workspace
  await assert.rejects(mine(d).grab("M1"), NotSandboxError);
});

// ---- the pointer

test("move sends the Lua cursor dispatcher with the layout point and reads the pointer back", async () => {
  const d = standard({ monitors: [monitor({ name: "M1", focused: true, x: 300, y: -40 })] });
  assert.deepEqual(await mine(d).move("M1", 500, 400), { x: 800, y: 360 });
  assert.deepEqual(d.calls.find((c) => c.args[0] === "dispatch")!.args, ["dispatch", "hl.dsp.cursor.move({ x = 800, y = 360 })"]);
  assert.deepEqual(d.desk.cursor, { x: 800, y: 360 });
});

test("move falls back to the old `dispatch movecursor X Y` on a Hyprland without Lua, in one argument, with a negative point", async () => {
  const d = standard({ dispatcher: "legacy", monitors: [monitor({ name: "M1", focused: true, x: -1920, y: -200 })] });
  assert.deepEqual(await mine(d).move("M1", 12, 34), { x: -1908, y: -166 });
  assert.deepEqual(d.calls.filter((c) => c.args[0] === "dispatch").map((c) => c.args.slice(1)), [["hl.dsp.cursor.move({ x = -1908, y = -166 })"], ["movecursor -1908 -166"]]);
});

test("move fails when neither form works, and when the pointer did not land where it was sent", async () => {
  await assert.rejects(mine(standard({ dispatcher: "never" })).move("M1", 5, 5), /pointer is at 0,0, not 5,5/);
  await assert.rejects(mine(standard({ fail: { "hyprctl dispatch": "nope" } })).move("M1", 5, 5), HyprlandError);
});

test("a move is refused with the sandbox away, a scratchpad over it, or an unknown layer up, and sends nothing to the pointer", async () => {
  const away = standard({ monitors: [monitor({ name: "M1", workspace: { id: 5, name: "5" }, focused: true })] });
  const pad = standard({ monitors: [monitor({ name: "M1", special: "special:pad", focused: true })] });
  const menu = standard({ layers: [{ monitor: "M1", level: 3, namespace: "menu", x: 0, y: 0, w: 300, h: 300 }] });
  await assert.rejects(mine(away).move("M1", 1, 1), NotSandboxError);
  await assert.rejects(mine(pad).move("M1", 1, 1), NotSandboxError);
  await assert.rejects(mine(menu).move("M1", 1, 1), LayerError);
  for (const d of [away, pad, menu]) assert.equal(d.calls.some((c) => c.args[0] === "dispatch"), false);
});

test("a click is: refusals, move, read the pointer back, then wlrctl, with the left button by default", async () => {
  const d = standard();
  const h = mine(d);
  await h.click("M1", 500, 400);
  await h.click("M1", 500, 400, "right");
  assert.deepEqual(inputCalls(d.calls).map((c) => c.args), [["pointer", "click", "left"], ["pointer", "click", "right"]]);
  assert.deepEqual(d.desk.cursor, { x: 500, y: 400 });
  const order = d.calls.map((c) => c.command + " " + c.args[0]);
  assert.ok(order.indexOf("hyprctl dispatch") < order.indexOf("wlrctl pointer"), "the pointer is moved before the click");
});

test("a double click is two presses, and the pointer is checked before each", async () => {
  const d = standard();
  await mine(d).click("M1", 300, 300, "left", 2);
  assert.deepEqual(inputCalls(d.calls).map((c) => c.args), [["pointer", "click", "left"], ["pointer", "click", "left"]]);
  const cursorReads = d.calls.filter((c) => c.args[0] === "cursorpos").length;
  assert.ok(cursorReads >= 3, `the pointer was read back after the move and before each press, read ${cursorReads} times`);
});

test("a click is not sent when the pointer was moved away between the move and the click (finding 5)", async () => {
  const d = standard();
  let reads = 0;
  d.desk.hook = (call, _i, desk) => {
    if (call.args.join(" ") === "-j activewindow" && ++reads === 2) desk.cursor = { x: 5, y: 5 }; // a person's hand, after the move was checked
  };
  await assert.rejects(mine(d).click("M1", 500, 400), /no click: the pointer moved from 500,400 to 5,5/);
  assert.deepEqual(inputCalls(d.calls), []);
});

test("a second press of a double click is not sent when the pointer moved after the first", async () => {
  const d = standard();
  d.desk.hook = (call, _i, desk) => {
    if (call.command === "wlrctl") desk.cursor = { x: 1, y: 1 };
  };
  await assert.rejects(mine(d).click("M1", 500, 400, "left", 2), /pointer moved/);
  assert.equal(inputCalls(d.calls).length, 1);
});

test("a click or scroll on a bar is refused, but a point beside it is not", async () => {
  const d = standard();
  await assert.rejects(mine(d).click("M1", 500, 20), /panel \(bar\)/);
  await assert.rejects(mine(d).scroll("M1", 500, 20, "down", 1), /panel \(bar\)/);
  assert.deepEqual(inputCalls(d.calls), []);
  await mine(d).click("M1", 500, 41);
  assert.equal(inputCalls(d.calls).length, 1);
});

test("a click is refused while the focused window is not on the sandbox, or no window has focus, and wlrctl is never run", async () => {
  const elsewhere = standard({ clients: [client({ address: W1, workspace: { id: 5, name: "5" } })], active: W1 });
  const none = standard({ active: undefined });
  await assert.rejects(mine(elsewhere).click("M1", 500, 400), /focused window is on workspace 5/);
  await assert.rejects(mine(none).click("M1", 500, 400), /no window has focus/);
  await assert.rejects(mine(none).scroll("M1", 500, 400, "down", 1), /no window has focus/);
  for (const d of [elsewhere, none]) assert.deepEqual(inputCalls(d.calls), []);
});

test("click and scroll refuse what is not a button, a count or a direction, or a silly amount", async () => {
  const d = standard();
  const h = mine(d);
  await assert.rejects(h.click("M1", 5, 5, "back" as never), HyprlandError);
  await assert.rejects(h.click("M1", 5, 5, "left", 3 as never), HyprlandError);
  await assert.rejects(h.scroll("M1", 5, 5, "sideways" as never, 1), HyprlandError);
  await assert.rejects(h.scroll("M1", 5, 5, "down", 0), HyprlandError);
  await assert.rejects(h.scroll("M1", 5, 5, "down", 51), HyprlandError);
  await assert.rejects(h.scroll("M1", 5, 5, "down", 1.5), HyprlandError);
  await assert.rejects(h.click("M1", 1920, 0), /outside the 1920x1080 image/);
  assert.deepEqual(inputCalls(d.calls), []);
});

test("a scroll step is 15 wlrctl units (one notch), in batches of ten steps, with the sign of its direction", async () => {
  const d = standard();
  const h = mine(d);
  await h.scroll("M1", 500, 400, "down", 3);
  await h.scroll("M1", 500, 400, "up", 2);
  await h.scroll("M1", 500, 400, "right", 1);
  await h.scroll("M1", 500, 400, "left", 25);
  assert.deepEqual(
    inputCalls(d.calls).map((c) => c.args.slice(2)),
    [["45", "0"], ["-30", "0"], ["0", "15"], ["0", "-150"], ["0", "-150"], ["0", "-75"]],
  );
});

test("a scroll stops between batches when the desktop changes under it", async () => {
  const d = standard();
  d.desk.hook = (call, _i, desk) => {
    if (call.command === "wlrctl") desk.layers.push({ monitor: "M1", level: 3, namespace: "menu", x: 0, y: 0, w: 200, h: 200 });
  };
  await assert.rejects(mine(d).scroll("M1", 500, 400, "down", 25), LayerError);
  assert.equal(inputCalls(d.calls).length, 1, "the first batch went, the second was refused");
});

// ---- the monitor that moved

test("input is refused, with what changed, once the monitor moved, turned or changed scale since the session started", async () => {
  const start = monitor({ name: "M1", focused: true, x: 0, y: 0 });
  const seen = (await standard({ monitors: [start] }).exec("hyprctl", ["-j", "monitors"]).then((b) => parseMonitors(b.toString())))[0]!;
  const cases: [Partial<Parameters<typeof monitor>[0]>, RegExp][] = [
    [{ x: -1920 }, /moved from 0,0 to -1920,0/],
    [{ y: 50 }, /moved from 0,0 to 0,50/],
    [{ scale: 1.5 }, /changed scale from 1 to 1.5/],
    [{ transform: 1 }, /rotated or flipped/],
    [{ transform: 4 }, /rotated or flipped/],
    [{ width: 1280, height: 720 }, /changed size from 1920x1080 to 1280x720/],
  ];
  for (const [change, why] of cases) {
    const d = standard({ monitors: [{ ...start, ...change }] });
    for (const act of [(h: ReturnType<typeof mine>) => h.move("M1", 5, 5, seen), (h: ReturnType<typeof mine>) => h.click("M1", 5, 5, "left", 1, seen), (h: ReturnType<typeof mine>) => h.type("M1", "x", seen), (h: ReturnType<typeof mine>) => h.key("M1", "Return", seen), (h: ReturnType<typeof mine>) => h.grab("M1", seen)]) {
      await assert.rejects(act(mine(d)), (err: Error) => err instanceof MonitorChangedError && why.test(err.message), JSON.stringify(change));
    }
    assert.deepEqual(inputCalls(d.calls), []);
    assert.equal(d.calls.some((c) => c.args[0] === "dispatch" || c.command === "grim"), false);
  }
});

test("input is refused when the monitor is unplugged mid-session", async () => {
  const d = standard();
  const seen = (await d.exec("hyprctl", ["-j", "monitors"]).then((b) => parseMonitors(b.toString())))[0]!;
  d.desk.monitors = [monitor({ name: "M2", focused: true, x: 0 })];
  await assert.rejects(mine(d).click("M1", 5, 5, "left", 1, seen), /monitor M1 is gone/);
  assert.deepEqual(inputCalls(d.calls), []);
});

// ---- finding 11: layers that may hold the keyboard

test("with no list of allowed panels, every input is refused and nothing is sent (finding 11)", async () => {
  const d = standard();
  const h = hyprland(d.exec, SANDBOX, undefined);
  await assert.rejects(h.move("M1", 1, 1), /have not been chosen/);
  await assert.rejects(h.click("M1", 500, 400), LayerError);
  await assert.rejects(h.scroll("M1", 500, 400, "down", 1), LayerError);
  await assert.rejects(h.type("M1", "x"), LayerError);
  await assert.rejects(h.key("M1", "Return"), LayerError);
  assert.deepEqual(inputCalls(d.calls), []);
  assert.equal(d.calls.some((c) => c.args[0] === "dispatch"), false);
});

test("an empty list is a choice: no panel is known to be safe, so a desktop with no panels works and any panel that is up refuses", async () => {
  const d = fakeDesktop({ clients: [client({ address: W1 })], active: W1 });
  await hyprland(d.exec, SANDBOX, []).type("M1", "hello");
  assert.equal(inputCalls(d.calls).length, 1);
});

test("every input is refused while a top or overlay layer that is not on the list is up, on any monitor, and the message names it", async () => {
  const d = standard({
    monitors: [monitor({ name: "M1", focused: true }), monitor({ name: "M2", x: 1920, workspace: { id: 7, name: "7" } })],
    layers: [{ monitor: "M2", level: 3, namespace: "launcher", x: 1920, y: 0, w: 400, h: 300 }],
  });
  const h = mine(d);
  for (const act of [() => h.move("M1", 1, 1), () => h.click("M1", 500, 400), () => h.scroll("M1", 500, 400, "down", 1), () => h.type("M1", "x"), () => h.key("M1", "Return")]) {
    await assert.rejects(act(), (err: Error) => err instanceof LayerError && /launcher/.test(err.message));
  }
  assert.deepEqual(inputCalls(d.calls), []);
  d.desk.layers = []; // closed again
  await h.type("M1", "x");
  assert.equal(inputCalls(d.calls).length, 1);
});

test("layers on the background and bottom levels never block input", async () => {
  const d = standard({ layers: [{ monitor: "M1", level: 0, namespace: "wallpaper", x: 0, y: 0, w: 1920, h: 1080 }, { monitor: "M1", level: 1, namespace: "widgets", x: 0, y: 0, w: 300, h: 300 }] });
  await mine(d, []).type("M1", "x");
  assert.equal(inputCalls(d.calls).length, 1);
});

test("a layer that cannot be listed fails closed", async () => {
  const d = standard({ fail: { "hyprctl -j layers": "no socket" } });
  await assert.rejects(mine(d).type("M1", "x"), HyprlandError);
  await assert.rejects(mine(d).click("M1", 500, 400), HyprlandError);
  assert.deepEqual(inputCalls(d.calls), []);
});

// ---- typing

test("text with a character the owner bound in the submap Hyprland is in is refused before it is typed, and the refusal does not say which", async () => {
  const secret = "hello world";
  const resize = standard({ binds: [{ modmask: 0, key: "h", submap: "resize" }, { modmask: 0, key: "Return", submap: "resize" }] });
  resize.desk.submap = "resize";
  await assert.rejects(mine(resize).type("M1", secret), (err: Error) => err instanceof HyprlandError && /key binds/.test(err.message) && !/hello|world|\bh\b/.test(err.message));
  await assert.rejects(mine(resize).type("M1", "no newline here\n"), /key binds/);
  await mine(resize).type("M1", "zzz"); // none of its characters is bound
  assert.deepEqual(inputCalls(resize.calls).map((c) => c.input), ["zzz"]);

  const normal = standard({ binds: [{ modmask: 0, key: "h", submap: "resize" }] }); // another submap's bind cannot fire in the normal one
  await mine(normal).type("M1", secret);
  assert.equal(inputCalls(normal.calls).length, 1);
});

test("typing is refused whenever the submap has a bind on a keycode or on every key, since the keys it takes cannot be told", async () => {
  for (const bind of [{ modmask: 0, key: "", keycode: 38 }, { modmask: 1, key: "", keycode: 38 }, { modmask: 0, key: "", catch_all: true }, { modmask: 0, key: "", keycode: 5, submap: "x", submap_universal: true }]) {
    const d = standard({ binds: [bind] });
    await assert.rejects(mine(d).type("M1", "abc"), /key binds/, JSON.stringify(bind));
    assert.deepEqual(inputCalls(d.calls), []);
  }
  const modified = standard({ binds: [{ modmask: 64, key: "", keycode: 38 }, { modmask: 64, key: "h" }] }); // Super binds cannot fire from typed characters
  await mine(modified).type("M1", "hello");
  assert.equal(inputCalls(modified.calls).length, 1);
});

test("typed punctuation and capitals are checked against binds by the name of their key", async () => {
  const d = standard({ binds: [{ modmask: 0, key: "comma" }, { modmask: 1, key: "Q" }] });
  await assert.rejects(mine(d).type("M1", "a, b"), /key binds/);
  await assert.rejects(mine(d).type("M1", "Quit"), /key binds/);
  await mine(d).type("M1", "fine.");
  assert.equal(inputCalls(d.calls).length, 1);
});

test("a Shift bind on a base key is hit by the shifted character that is typed with it", async () => {
  const d = standard({ binds: [{ modmask: 1, key: "1" }, { modmask: 1, key: "apostrophe" }] });
  await assert.rejects(mine(d).type("M1", "Hi!"), /key binds/);
  await assert.rejects(mine(d).type("M1", 'say "x"'), /key binds/);
  await mine(d).type("M1", "Hi there");
  assert.equal(inputCalls(d.calls).length, 1);
});

test("a bound character late in a long text refuses before anything is typed, not after the first chunk", async () => {
  const d = standard({ binds: [{ modmask: 0, key: "q", submap: "x" }] });
  d.desk.submap = "x";
  await assert.rejects(mine(d).type("M1", "a".repeat(TYPE_CHUNK + 5) + "q"), /key binds/);
  assert.deepEqual(inputCalls(d.calls), []);
});

test("older Hyprland's true for fullscreen counts as fullscreen", () => {
  const [w] = parseClients(JSON.stringify([{ address: "0x1", at: [0, 0], size: [1, 1], workspace: { name: "a" }, monitor: 0, fullscreen: true, class: "c", title: "t" }]));
  assert.equal(w!.fullscreen, 2);
});

test("a command killed after writing most of an image does not put the image in its error", async () => {
  await assert.rejects(
    realExec(process.execPath, ["-e", "process.stdout.write('P6 ' + 'x'.repeat(5000)); process.exit(3)"]),
    (err: Error) => err.message.length < 300 && /grim|failed/.test(err.message + "failed"),
  );
});

test("typed text goes to wtype on standard input, and never into an argument", async () => {
  const d = standard();
  const secret = "hunter2 -- $(rm -rf) 'q' \"d\" -k";
  await mine(d).type("M1", secret);
  const [call] = inputCalls(d.calls);
  assert.deepEqual(call!.args, ["-"]);
  assert.equal(call!.input, secret);
  assert.equal(d.calls.some((c) => c.args.some((a) => a.includes("hunter2") || a.includes("rm -rf"))), false);
});

test("a line break stays a line break for wtype to press as Return, and CRLF and CR become one", async () => {
  const d = standard();
  await mine(d).type("M1", "line1\r\nline2\rline3\n\ttab");
  assert.equal(inputCalls(d.calls)[0]!.input, "line1\nline2\nline3\n\ttab");
});

test("long text goes in chunks, and the keyboard target is checked before each chunk after the first", async () => {
  const d = standard();
  const text = "a".repeat(TYPE_CHUNK * 2 + 5);
  await mine(d).type("M1", text);
  const typed = inputCalls(d.calls);
  assert.deepEqual(typed.map((c) => c.input!.length), [TYPE_CHUNK, TYPE_CHUNK, 5]);
  assert.equal(typed.map((c) => c.input).join(""), text);
  const order = d.calls.map((c) => (c.command === "wtype" ? "T" : c.args.join(" ") === "-j activewindow" ? "A" : ""));
  assert.equal(order.filter((o) => o === "A").length, 3, "one read of the focus before each chunk");
  assert.ok(order.join("").startsWith("ATAT"), `focus read before every chunk: ${order.join("")}`);
});

test("text is never split in the middle of a character made of two code units", async () => {
  const d = standard();
  const text = "😀".repeat(TYPE_CHUNK + 1);
  await mine(d).type("M1", text);
  const typed = inputCalls(d.calls).map((c) => c.input!);
  assert.equal(typed.join(""), text);
  for (const chunk of typed) assert.equal([...chunk].every((ch) => ch === "😀"), true);
});

test("typing stops with KEYBOARD_MOVED the moment the focus is on another window, and the rest is not typed", async () => {
  const d = standard({ clients: [client({ address: W1 }), client({ address: "0x2000", at: [500, 500] })] });
  let wtypes = 0;
  d.desk.hook = (call, _i, desk) => {
    if (call.command === "wtype" && ++wtypes === 1) desk.active = "0x2000"; // another window takes the focus after the first chunk
  };
  await assert.rejects(mine(d).type("M1", "x".repeat(TYPE_CHUNK * 3)), KeyboardMovedError);
  assert.equal(inputCalls(d.calls).length, 1);
});

test("typing stops when a menu opens between chunks, with the layer's own sentence", async () => {
  const d = standard();
  let wtypes = 0;
  d.desk.hook = (call, _i, desk) => {
    if (call.command === "wtype" && ++wtypes === 1) desk.layers.push({ monitor: "M1", level: 3, namespace: "menu", x: 0, y: 0, w: 100, h: 100 });
  };
  await assert.rejects(mine(d).type("M1", "x".repeat(TYPE_CHUNK * 3)), /menu is open/);
  assert.equal(inputCalls(d.calls).length, 1);
});

test("typing is refused when the focused monitor, the focused window or the workspace is not the sandbox, and wtype is never run", async () => {
  const otherMonitor = standard({ monitors: [monitor({ name: "M1", workspace: { id: 14, name: "14" }, focused: true })] });
  const otherWindow = standard({ clients: [client({ address: W1, workspace: { id: 1, name: "1" } })] });
  const noWindow = standard({ active: undefined });
  const noFocus = standard({ monitors: [monitor({ name: "M1", focused: false })] });
  const pad = standard({ monitors: [monitor({ name: "M1", focused: true, special: "special:pad" })] });
  await assert.rejects(mine(otherMonitor).type("M1", "x"), NotSandboxError);
  await assert.rejects(mine(otherWindow).type("M1", "x"), /focused window is on workspace 1/);
  await assert.rejects(mine(otherWindow).key("M1", "Return"), NotSandboxError);
  await assert.rejects(mine(noWindow).type("M1", "x"), /no window has focus/);
  await assert.rejects(mine(noFocus).type("M1", "x"), /keyboard is on a different monitor/);
  await assert.rejects(mine(pad).type("M1", "x"), /scratchpad/);
  for (const d of [otherMonitor, otherWindow, noWindow, noFocus, pad]) assert.deepEqual(inputCalls(d.calls), []);
});

test("an abort stops typing before the next chunk and wtype is not started", async () => {
  const d = standard();
  const control = new AbortController();
  d.desk.hook = (call) => {
    if (call.command === "wtype") control.abort(new Error("stopped"));
  };
  await assert.rejects(mine(d).type("M1", "x".repeat(TYPE_CHUNK * 3), undefined, control.signal), /stopped/);
  assert.equal(inputCalls(d.calls).length, 1);
});

test("a failing wtype never puts the typed text in the error: only the exit code", async () => {
  const secret = "s3cret-value-1234";
  // The real exec runs a real program that prints its input to stderr and exits 3, as a noisy wtype might.
  await assert.rejects(
    realExec(process.execPath, ["-e", "process.stderr.write(require('fs').readFileSync(0, 'utf8')); process.exit(3)"], secret),
    (err: Error) => err instanceof HyprlandError && !err.message.includes(secret) && /exit code 3/.test(err.message),
  );
  // and with no input, the tool's own words are kept for the owner
  await assert.rejects(realExec(process.execPath, ["-e", "process.stderr.write('no such output'); process.exit(1)"]), /no such output/);
});

test("the real exec passes an abort through as the signal's reason", async () => {
  const control = new AbortController();
  const pending = realExec(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], undefined, control.signal);
  control.abort(new Error("stopped on purpose"));
  await assert.rejects(pending, /stopped on purpose/);
});

// ---- keys

test("a key press is wtype with the modifiers held, and combinations are checked before wtype runs", async () => {
  const d = standard();
  const h = mine(d);
  await h.key("M1", "Return");
  await h.key("M1", "Escape");
  await h.key("M1", "ctrl+s");
  await h.key("M1", "ctrl+shift+z");
  await h.key("M1", "shift+Tab");
  assert.deepEqual(inputCalls(d.calls).map((c) => c.args), [
    ["-k", "Return"],
    ["-k", "Escape"],
    ["-M", "ctrl", "-k", "s", "-m", "ctrl"],
    ["-M", "ctrl", "-M", "shift", "-k", "z", "-m", "shift", "-m", "ctrl"],
    ["-M", "shift", "-k", "Tab", "-m", "shift"],
  ]);
});

test("a blocked, unlisted or odd key never reaches wtype", async () => {
  const d = standard();
  const h = mine(d);
  for (const bad of ["super+Return", "alt+F4", "ctrl+alt+Delete", "ctrl+alt+t", "XF86PowerOff", "ctrl+q", "-M", "Return -M logo", "", "a b", "Super_L;rm", "ctrl", "ctrl+shift+alt+x"]) {
    await assert.rejects(h.key("M1", bad), HyprlandError, bad);
  }
  assert.deepEqual(inputCalls(d.calls), []);
});

test("a combination that is one of the owner's binds is refused on a Lua config and on an old one alike, without echoing the bind", async () => {
  const d = standard({
    binds: [
      { modmask: 0, key: "F12" },
      { modmask: 4, key: "S" },
      { modmask: 64, key: "Return" },
      { modmask: 5, key: "", keycode: 38 },
    ],
  });
  const h = mine(d);
  await assert.rejects(h.key("M1", "F12"), /one of your Hyprland key binds/);
  await assert.rejects(h.key("M1", "ctrl+s"), /one of your Hyprland key binds/);
  await assert.rejects(h.key("M1", "ctrl+shift+z"), /one of your Hyprland key binds/, "a keycode bind with the same modifiers could be any key");
  await h.key("M1", "ctrl+c"); // not bound
  await h.key("M1", "Return"); // only Super+Return is bound
  assert.equal(inputCalls(d.calls).length, 2);
  try {
    await h.key("M1", "F12");
  } catch (err) {
    assert.doesNotMatch((err as Error).message, /secret-argument/);
  }
});

test("binds in another submap do not block a key, and the current submap's binds do, with catch-all binds blocking every key", async () => {
  const d = standard({ binds: [{ modmask: 0, key: "Return", submap: "resize" }, { modmask: 0, key: "", catch_all: true, submap: "locked" }, { modmask: 0, key: "Tab", submap: "x", submap_universal: true }] });
  const h = mine(d);
  await h.key("M1", "Return"); // in the normal submap, a bind of "resize" cannot fire
  await assert.rejects(h.key("M1", "Tab"), /key binds/, "a bind that works in every submap");
  d.desk.submap = "resize";
  await assert.rejects(h.key("M1", "Return"), /key binds/);
  d.desk.submap = "locked";
  await assert.rejects(h.key("M1", "a"), /key binds/);
});

test("a key press is refused when the owner's binds cannot be read, so a failed read is never 'no binds'", async () => {
  const d = standard({ fail: { "hyprctl -j binds": "socket gone" } });
  await assert.rejects(mine(d).key("M1", "Return"), HyprlandError);
  const odd = standard();
  const real = odd.exec;
  const h = hyprland(async (c, a, i, s) => (c === "hyprctl" && a.join(" ") === "-j binds" ? Buffer.from("{}") : real(c, a, i, s)), SANDBOX, ALLOWED);
  await assert.rejects(h.key("M1", "Return"), /list of your key binds/);
  assert.deepEqual(inputCalls(d.calls), []);
  assert.deepEqual(inputCalls(odd.calls), []);
});

test("releasing modifiers sends no key, only -m for each modifier, and works while a refusal is in force", async () => {
  const d = standard({ monitors: [monitor({ name: "M1", workspace: { id: 5, name: "5" }, focused: true })] });
  await mine(d).releaseModifiers();
  const [call] = inputCalls(d.calls);
  assert.equal(call!.command, "wtype");
  assert.ok(call!.args.length > 0 && call!.args.every((a, i) => (i % 2 === 0 ? a === "-m" : /^(shift|ctrl|alt|logo|altgr)$/.test(a))), call!.args.join(" "));
});

// ---- the window and the clipboard

test("an answer from hyprctl that is not JSON is an error for the owner, not a crash", async () => {
  const d = standard();
  const real = d.exec;
  const h = hyprland(async (c, a, i, s) => (c === "hyprctl" && a.join(" ") === "-j activewindow" ? Buffer.from("") : real(c, a, i, s)), SANDBOX, ALLOWED);
  await assert.rejects(h.activeWindow(), /did not return readable JSON/);
  await assert.rejects(h.type("M1", "x"), HyprlandError);
  assert.deepEqual(inputCalls(d.calls), []);
});

test("the focused window carries its address, and nothing focused is undefined", async () => {
  const d = standard();
  const w = await mine(d).activeWindow();
  assert.equal(w!.address, W1);
  assert.equal(w!.class, "editor");
  assert.equal(await mine(standard({ active: undefined })).activeWindow(), undefined);
});

test("the clipboard text goes through standard input, never a command line", async () => {
  const d = standard();
  const h = mine(d);
  await h.copy("clipboard secret");
  assert.equal(await h.paste(), "clipboard secret");
  const copy = d.calls.find((c) => c.command === "wl-copy")!;
  assert.deepEqual(copy.args, []);
  assert.equal(copy.input, "clipboard secret");
});

test("only hyprctl, grim, wlrctl, wtype, wl-copy and wl-paste are ever run: no ydotool, no uinput, no shell, no run_command", async () => {
  const d = standard();
  const h = mine(d);
  await h.screenshot("M1");
  await h.grab("M1");
  await h.move("M1", 500, 400);
  await h.click("M1", 500, 400, "left", 2);
  await h.scroll("M1", 500, 400, "down", 1);
  await h.type("M1", "a\nb");
  await h.key("M1", "Tab");
  await h.key("M1", "ctrl+c");
  await h.releaseModifiers();
  await h.copy("x");
  await h.paste();
  await h.activeWindow();
  await h.clients();
  await h.binds();
  assert.deepEqual(toolsUsed(d.calls), ["grim", "hyprctl", "wl-copy", "wl-paste", "wlrctl", "wtype"]);
  assert.equal(d.calls.some((c) => c.args.some((a) => /ydotool|uinput|run_command/.test(a))), false);
});
