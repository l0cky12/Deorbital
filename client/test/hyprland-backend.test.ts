import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HYPRLAND_PLATFORM, type Backend, type Rect, type WindowId } from "../backend.ts";
import { createDesktop } from "../desktop.ts";
import { logicalSize, TYPE_CHUNK } from "../hyprland.ts";
import { openHyprlandBackend, type HyprlandBackendOptions } from "../hyprland-backend.ts";
import type { Raster } from "../image.ts";
import { KEYBOARD_MOVED } from "../linux.ts";
import { client, fakeDesktop, inputCalls, monitor, SANDBOX, toolsUsed, type Desk, type FMonitor } from "./hypr-fake.ts";

const signal = new AbortController().signal;
const W1 = "0x5631efa25080"; // a real-looking address: it does not fit 32 bits

/** The desktop with one window on the sandbox monitor and no panel at all, which is a desktop with no bar. */
function desk(over: Partial<Desk> = {}) {
  const monitors = over.monitors ?? [monitor({ name: "M1", focused: true })];
  const home = monitors.find((m) => m.workspace.name === SANDBOX) ?? monitors[0]!;
  return fakeDesktop({
    monitors,
    clients: [client({ address: W1, monitor: home.name, at: [home.x + 5, home.y + 5], size: [200, 100], class: "editor", title: "notes", pid: 7 })],
    active: W1,
    ...over,
  });
}

const open = (d: ReturnType<typeof desk>, opts: HyprlandBackendOptions = {}): Promise<Backend> =>
  openHyprlandBackend({ exec: d.exec, allowedLayers: [], watchMs: 0, readProgram: (pid) => (pid === 7 ? "editorbin" : ""), ...opts });

// ---- choosing the monitor

test("the screen is the layout size of the focused monitor, the platform is Hyprland, and the scale is the monitor's", async () => {
  const b = await open(desk({ monitors: [monitor({ name: "M1", width: 2560, height: 1600, scale: 1.5, focused: true })] }));
  assert.equal(b.platform, HYPRLAND_PLATFORM);
  assert.deepEqual(b.screen, { width: 1707, height: 1067 });
  assert.equal(b.scale, 1.5);
  b.close();
});

test("without a named monitor the focused one is used, whatever it is called or where it is", async () => {
  const d = desk({
    monitors: [monitor({ name: "alpha", x: 0 }), monitor({ name: "bravo", x: 1920, workspace: { id: 1, name: SANDBOX }, focused: true, width: 1280, height: 720 })],
  });
  const b = await open(d);
  assert.deepEqual(b.screen, { width: 1280, height: 720 });
  b.close();
});

test("a named monitor is used even when another one has the focus, and the sandbox must be showing on it", async () => {
  const d = desk({
    monitors: [monitor({ name: "alpha", focused: true, workspace: { id: 2, name: "2" } }), monitor({ name: "bravo", x: 1920, width: 1280, height: 720 })],
    clients: [client({ address: W1, monitor: "bravo" })],
  });
  const b = await open(d, { monitor: "bravo" });
  assert.deepEqual(b.screen, { width: 1280, height: 720 });
  b.close();
  await assert.rejects(open(d, { monitor: "alpha" }), /not showing|is showing workspace 2/);
});

test("the client does not start when the sandbox is not showing on the monitor, a scratchpad covers it, or no monitor can be used", async () => {
  await assert.rejects(open(desk({ monitors: [monitor({ name: "M1", focused: true, workspace: { id: 3, name: "3" } })] })), /showing workspace 3, not the sandbox workspace/);
  await assert.rejects(open(desk({ monitors: [monitor({ name: "M1", focused: true, special: "special:pad" })] })), /scratchpad/);
  await assert.rejects(open(desk({ monitors: [monitor({ name: "M1", focused: false })] })), /No monitor has the focus/);
  await assert.rejects(open(desk(), { monitor: "nope" }), /not one this client can use.*M1/);
  await assert.rejects(open(desk({ monitors: [monitor({ name: "M1", focused: true }), monitor({ name: "M2", x: 1920, mirrorOf: "M1" })] }), { monitor: "M2" }), /mirrors another/);
});

test("a mirror is never chosen, even with the focus, and a monitor that is switched off is not in the list at all", async () => {
  const d = desk({ monitors: [monitor({ name: "M1", focused: false }), monitor({ name: "M2", x: 1920, mirrorOf: "M1", focused: true }), monitor({ name: "M3", x: 3840, disabled: true })] });
  await assert.rejects(open(d), /No monitor has the focus.*M1/);
  await assert.rejects(open(d, { monitor: "M3" }), /not one this client can use/);
});

test("the client does not start when the owner's binds cannot be read, since no key could then be checked", async () => {
  await assert.rejects(open(desk({ fail: { "hyprctl -j binds": "no socket" } })), /hyprctl -j binds failed|no socket/);
});

// ---- many desktops: where a click lands

interface Layout {
  name: string;
  monitors: FMonitor[];
}
const base = (over: Partial<FMonitor> & { name: string }): FMonitor => monitor({ workspace: { id: 9, name: "9" }, ...over });
const LAYOUTS: Layout[] = [
  { name: "a single monitor", monitors: [base({ name: "only", focused: true, workspace: { id: 1, name: SANDBOX } })] },
  { name: "monitors stacked vertically", monitors: [base({ name: "top", x: 0, y: 0 }), base({ name: "bottom", x: 0, y: 1080, focused: true, workspace: { id: 1, name: SANDBOX } })] },
  { name: "a monitor left of and above the origin", monitors: [base({ name: "main", x: 0, y: 0 }), base({ name: "far", x: -1920, y: -1080, focused: true, workspace: { id: 1, name: SANDBOX } })] },
  { name: "a monitor left of the origin, with the sandbox on the one at the origin", monitors: [base({ name: "left", x: -2560, y: 200, width: 2560, height: 1440 }), base({ name: "origin", x: 0, y: 0, focused: true, workspace: { id: 1, name: SANDBOX } })] },
  {
    name: "mixed scales on one desktop",
    monitors: [
      base({ name: "s1", x: 0, y: 0, width: 1920, height: 1080, scale: 1 }),
      base({ name: "s125", x: 1920, y: 0, width: 2560, height: 1440, scale: 1.25 }),
      base({ name: "s15", x: 3968, y: -100, width: 2560, height: 1600, scale: 1.5, focused: true, workspace: { id: 1, name: SANDBOX } }),
      base({ name: "s53", x: 5675, y: 40, width: 2560, height: 1600, scale: 5 / 3 }),
      base({ name: "s2", x: 7211, y: 0, width: 3840, height: 2160, scale: 2 }),
    ],
  },
  ...Array.from({ length: 8 }, (_, transform): Layout => ({
    name: `transform ${transform}`,
    monitors: [base({ name: "a", x: -700, y: 30 }), base({ name: "b", x: 100, y: -50, width: 1600, height: 900, transform, scale: 1.25, focused: true, workspace: { id: 1, name: SANDBOX } })],
  })),
];

for (const layout of LAYOUTS) {
  test(`${layout.name}: a click at a screenshot pixel lands on the monitor's offset plus the pixel, and no other monitor is used`, async () => {
    const chosen = layout.monitors.find((m) => m.focused)!;
    const d = desk({ monitors: layout.monitors });
    d.desk.clients = [client({ address: W1, monitor: chosen.name, at: [chosen.x + 5, chosen.y + 5], size: [400, 300], class: "editor" })];
    const b = await open(d);
    const logical = logicalSize({ width: chosen.width, height: chosen.height, scale: chosen.scale ?? 1, transform: chosen.transform ?? 0 });
    assert.deepEqual(b.screen, logical);
    await b.click({ x: 10, y: 20 }, "left", 1, signal);
    assert.deepEqual(d.desk.cursor, { x: chosen.x + 10, y: chosen.y + 20 });
    await b.move({ x: logical.width - 1, y: logical.height - 1 }, signal);
    assert.deepEqual(d.desk.cursor, { x: chosen.x + logical.width - 1, y: chosen.y + logical.height - 1 });
    await assert.rejects(b.click({ x: logical.width, y: 0 }, "left", 1, signal), /outside the/);
    await assert.rejects(b.move({ x: -1, y: 0 }, signal), /outside the/);
    // the screenshot is of the chosen monitor only
    assert.ok(d.calls.filter((c) => c.command === "grim").every((c) => c.args.includes(chosen.name)));
    b.close();
  });

  test(`${layout.name}: a screenshot is of the chosen monitor, with its size checked, and covers the whole screen`, async () => {
    const chosen = layout.monitors.find((m) => m.focused)!;
    const d = desk({ monitors: layout.monitors });
    let seen: Raster | undefined;
    const b = await open(d, { encode: (image) => ((seen = image), Buffer.from("jpeg")) });
    const jpeg = await b.capture(b.screen, [], signal);
    assert.equal(jpeg.toString(), "jpeg");
    assert.deepEqual({ width: seen!.width, height: seen!.height }, b.screen);
    assert.ok(d.calls.some((c) => c.command === "grim" && c.args[c.args.indexOf("-o") + 1] === chosen.name));
    b.close();
  });
}

test("on a Hyprland that only knows the old dispatcher, a click still lands, including at a negative position", async () => {
  const d = desk({ dispatcher: "legacy", monitors: [monitor({ name: "M1", focused: true, x: -1920, y: -40 })] });
  const b = await open(d);
  await b.click({ x: 100, y: 50 }, "left", 1, signal);
  assert.deepEqual(d.desk.cursor, { x: -1820, y: 10 });
  assert.ok(d.calls.some((c) => c.args[1] === "movecursor -1820 10"));
  b.close();
});

test("on a desktop with no bar and no panel at all, input works with an empty allowed list", async () => {
  const d = desk({ layers: [] });
  const b = await open(d, { allowedLayers: [] });
  await b.type("hello", signal);
  await b.key("Return", signal);
  assert.equal(inputCalls(d.calls).length, 2);
  b.close();
});

// ---- finding 11 and the scratchpad, through the Backend

test("with no list of allowed panels every input is refused through the Backend, and nothing reaches wtype or wlrctl", async () => {
  const d = desk();
  const b = await open(d, { allowedLayers: undefined });
  await assert.rejects(b.click({ x: 10, y: 10 }, "left", 1, signal), /have not been chosen/);
  await assert.rejects(b.type("x", signal), /have not been chosen/);
  await assert.rejects(b.key("Return", signal), /have not been chosen/);
  await assert.rejects(b.keyboardTarget(signal), /have not been chosen/);
  await assert.rejects(b.windowAt({ x: 10, y: 10 }, signal), /have not been chosen/);
  assert.deepEqual(inputCalls(d.calls), []);
  b.close();
});

test("a menu that may hold the keyboard refuses every input and every read of the focus, and lets them through once it is closed", async () => {
  const d = desk({ layers: [{ monitor: "M1", level: 3, namespace: "launcher", x: 0, y: 0, w: 400, h: 400 }] });
  const b = await open(d);
  await assert.rejects(b.click({ x: 600, y: 600 }, "left", 2, signal), /launcher/);
  await assert.rejects(b.move({ x: 600, y: 600 }, signal), /launcher/);
  await assert.rejects(b.scroll({ x: 600, y: 600 }, "down", 2, signal), /launcher/);
  await assert.rejects(b.type("x", signal), /launcher/);
  await assert.rejects(b.key("Return", signal), /launcher/);
  await assert.rejects(b.keyboardTarget(signal), /launcher/, "the focus Hyprland reports is stale while the menu is up");
  assert.deepEqual(inputCalls(d.calls), []);
  d.desk.layers = [];
  await b.type("x", signal);
  assert.equal(inputCalls(d.calls).length, 1);
  b.close();
});

test("a scratchpad opened over the sandbox refuses input and the keyboard target, so the model is never shown or typing into it", async () => {
  const d = desk();
  const b = await open(d);
  d.desk.monitors[0]!.special = "special:pad";
  await assert.rejects(b.click({ x: 10, y: 10 }, "left", 1, signal), /scratchpad/);
  await assert.rejects(b.type("x", signal), /scratchpad/);
  await assert.rejects(b.keyboardTarget(signal), /scratchpad/);
  await assert.rejects(b.capture(b.screen, [], signal), /scratchpad/);
  await assert.rejects(b.privateWindows(["x"], signal), /scratchpad/);
  assert.deepEqual(inputCalls(d.calls), []);
  b.close();
});

test("the sandbox workspace switched away from the monitor refuses input and screenshots", async () => {
  const d = desk();
  const b = await open(d);
  d.desk.monitors[0]!.workspace = { id: 4, name: "4" };
  await assert.rejects(b.click({ x: 10, y: 10 }, "left", 1, signal), /workspace 4, not the sandbox/);
  await assert.rejects(b.capture(b.screen, [], signal), /workspace 4, not the sandbox/);
  assert.deepEqual(inputCalls(d.calls), []);
  b.close();
});

// ---- a monitor that changes mid-session

test("a monitor that is moved, rotated or rescaled mid-session refuses clicks, and resized() says so", async () => {
  for (const change of [{ x: -1920 }, { y: 10 }, { scale: 2 }, { transform: 2 }, { transform: 1 }] as Partial<FMonitor>[]) {
    const d = desk();
    const b = await open(d);
    Object.assign(d.desk.monitors[0]!, change);
    await assert.rejects(b.click({ x: 10, y: 10 }, "left", 1, signal), /so a click would land in the wrong place/, JSON.stringify(change));
    await assert.rejects(b.type("x", signal), /wrong place/);
    await assert.rejects(b.capture(b.screen, [], signal), /wrong place/);
    const size = logicalSize({ width: 1920, height: 1080, scale: (change.scale as number) ?? 1, transform: (change.transform as number) ?? 0 });
    if (size.width !== 1920 || size.height !== 1080) assert.deepEqual(await b.resized(), size, JSON.stringify(change));
    else await assert.rejects(b.resized(), /moved, turned or changed scale/);
    assert.deepEqual(inputCalls(d.calls), []);
    b.close();
  }
});

test("resized() is undefined while nothing changed, and rejects when the monitor was unplugged", async () => {
  const d = desk({ monitors: [monitor({ name: "M1", focused: true }), monitor({ name: "M2", x: 1920, workspace: { id: 2, name: "2" } })] });
  const b = await open(d);
  assert.equal(await b.resized(), undefined);
  d.desk.monitors[1]!.x = 4000; // another monitor moving changes nothing for this one
  assert.equal(await b.resized(), undefined);
  d.desk.monitors = d.desk.monitors.slice(1);
  await assert.rejects(b.resized(), /unplugged, switched off or turned into a mirror/);
  await assert.rejects(b.click({ x: 10, y: 10 }, "left", 1, signal), /gone/);
  b.close();
});

test("one failed read of the monitor is not the end of the session, and does not pass for a changed screen", async () => {
  const d = desk();
  const b = await open(d);
  d.desk.fail = { "hyprctl -j monitors": "busy" };
  assert.equal(await b.resized(), undefined);
  await assert.rejects(b.click({ x: 10, y: 10 }, "left", 1, signal), /monitors failed|busy/, "the input checks the monitor itself and refuses");
  assert.deepEqual(inputCalls(d.calls), []);
  b.close();
});

test("lost resolves with a sentence when the monitor is unplugged, and after Hyprland stops answering, but not for one bad read", async () => {
  const d = desk();
  const b = await open(d, { watchMs: 5 });
  await new Promise((r) => setTimeout(r, 30));
  d.desk.monitors = [monitor({ name: "M2", focused: true })];
  assert.match(await b.lost, /unplugged, switched off or turned into a mirror/);
  b.close();

  const flaky = desk();
  const f = await open(flaky, { watchMs: 5 });
  flaky.desk.fail = { "hyprctl -j monitors": "socket closed" };
  assert.equal(await f.lost, "Hyprland stopped answering, so the client stopped.");
  f.close();
});

// ---- windows

test("a window's id is its address and stays the same while its title changes", async () => {
  const d = desk({ layers: [] });
  const b = await open(d);
  const first = (await b.keyboardTarget(signal))!;
  const named = await b.describe(first, signal);
  assert.deepEqual(named, { id: W1, title: "notes", class: "editor", program: "editorbin" });
  d.desk.clients[0]!.title = "something else entirely";
  const second = (await b.keyboardTarget(signal))!;
  assert.equal(second, first);
  assert.equal((await b.describe(second, signal)).title, "something else entirely");
  assert.equal((await b.describe(second, signal)).id, named.id);
  b.close();
});

test("the window at a point is the one on top there, a point with none is the bare desktop, and a window on another workspace is never one", async () => {
  const d = desk({
    clients: [
      client({ address: "0x10", at: [0, 0], size: [500, 500], focusHistoryID: 3, class: "tiled" }),
      client({ address: "0x20", at: [100, 100], size: [200, 200], floating: true, focusHistoryID: 4, class: "float" }),
      client({ address: "0x30", at: [0, 0], size: [1920, 1080], workspace: { id: 7, name: "7" }, class: "elsewhere" }),
      client({ address: "0x40", at: [600, 0], size: [100, 100], hidden: true, class: "hidden" }),
    ],
    active: "0x10",
  });
  const b = await open(d);
  const at = async (x: number, y: number) => {
    const id = await b.windowAt({ x, y }, signal);
    return id === undefined ? undefined : (await b.describe(id, signal)).class;
  };
  assert.equal(await at(150, 150), "float");
  assert.equal(await at(10, 10), "tiled");
  assert.equal(await at(650, 50), undefined, "a hidden window is not there");
  assert.equal(await at(1000, 900), undefined, "the bare desktop; the window on workspace 7 is not on screen");
  await assert.rejects(b.describe(0x30 as WindowId, signal), /no longer on the sandbox/);
  b.close();
});

test("a point on a bar is refused rather than reported as the window under it, but a full-size canvas layer is not a panel", async () => {
  const d = desk({
    layers: [
      { monitor: "M1", level: 2, namespace: "bar", x: 0, y: 0, w: 1920, h: 40 },
      { monitor: "M1", level: 3, namespace: "notify", x: 0, y: 0, w: 1920, h: 1080 },
    ],
    clients: [client({ address: W1, at: [0, 0], size: [1920, 1080], floating: true })],
  });
  const b = await open(d, { allowedLayers: ["bar", "notify"] });
  await assert.rejects(b.windowAt({ x: 100, y: 10 }, signal), /panel \(bar\)/);
  assert.ok(await b.windowAt({ x: 100, y: 500 }, signal));
  b.close();
});

test("the keyboard target is the focused window, and a window not on the sandbox is refused rather than described", async () => {
  const d = desk({ clients: [client({ address: W1, workspace: { id: 5, name: "5" } })], active: W1 });
  const b = await open(d);
  await assert.rejects(b.keyboardTarget(signal), /focused window is on workspace 5/);
  d.desk.active = undefined;
  await assert.rejects(b.keyboardTarget(signal), /no window has focus/);
  b.close();
});

// ---- never-capture

test("private windows are the visible ones whose title, class, original title or program contains a rule, in the screenshot's pixels", async () => {
  const d = desk({
    monitors: [monitor({ name: "M1", focused: true, x: -1000, y: 0, width: 1000, height: 600 })],
    clients: [
      client({ address: "0x10", at: [-1100, 50], size: [300, 100], title: "My PASSWORD vault", class: "box" }),
      client({ address: "0x20", at: [-500, 200], size: [100, 100], title: "plain", class: "Bank-App" }),
      client({ address: "0x30", at: [-500, 400], size: [100, 100], title: "plain", class: "other", pid: 7 }),
      client({ address: "0x40", at: [-900, 300], size: [100, 100], title: "plain password", class: "x", workspace: { id: 3, name: "3" } }),
      client({ address: "0x50", at: [-900, 300], size: [100, 100], title: "plain password", class: "x", hidden: true }),
      client({ address: "0x60", at: [-900, 450], size: [100, 100], title: "tidy", class: "clean" }),
    ],
    active: "0x60",
  });
  const b = await open(d);
  const found = await b.privateWindows(["password", "bank-app", "editorbin"], signal);
  const rects = new Map([...found].map(([id, r]) => [`0x${id.toString(16)}`, r]));
  assert.deepEqual([...rects.keys()].sort(), ["0x10", "0x20", "0x30"]);
  assert.deepEqual(rects.get("0x10"), { x: 0, y: 50, width: 200, height: 100 }, "100 pixels hang off the left edge and are cut");
  assert.deepEqual(rects.get("0x20"), { x: 500, y: 200, width: 100, height: 100 });
  b.close();
});

test("a private window dragged half onto the sandbox monitor is blanked there and refused for input, though it reports the other monitor", async () => {
  const d = desk({
    monitors: [monitor({ name: "M1", x: 0, workspace: { id: 5, name: "5" } }), monitor({ name: "M2", x: 1920, focused: true })],
    clients: [
      client({ address: W1, monitor: "M2", at: [2100, 100], size: [300, 300] }),
      client({ address: "0x7700", monitor: "M1", workspace: { id: 5, name: "5" }, at: [1800, 200], size: [400, 200], floating: true, title: "my vault", focusHistoryID: 1 }),
    ],
    active: W1,
  });
  const b = await open(d);
  const found = await b.privateWindows(["vault"], signal);
  assert.deepEqual([...found.values()], [{ x: 0, y: 200, width: 280, height: 200 }], "the 280 pixels of it on this monitor, in this monitor's pixels");
  const id = (await b.windowAt({ x: 100, y: 250 }, signal))!;
  assert.equal(id, 0x7700 as WindowId, "a click there would reach it, so locate names it and the shared steps refuse it");
  assert.equal(found.has(id), true);
  b.close();
});

test("a pinned window from another workspace that shows over the sandbox is a private window too", async () => {
  const d = desk({ clients: [client({ address: "0x10", at: [0, 0], size: [50, 50], workspace: { id: 6, name: "6" }, pinned: true, title: "secret thing" }), client({ address: W1 })] });
  const b = await open(d);
  assert.equal((await b.privateWindows(["secret"], signal)).size, 1);
  b.close();
});

test("with no rules the window list is not read; when it cannot be read the answer is a failure, never 'none'", async () => {
  const d = desk();
  const b = await open(d);
  const before = d.calls.length;
  assert.equal((await b.privateWindows([], signal)).size, 0);
  assert.equal(d.calls.length, before);
  d.desk.fail = { "hyprctl -j clients": "socket gone" };
  await assert.rejects(b.privateWindows(["x"], signal), /clients failed|socket gone/);
  b.close();
});

test("capture paints the private windows and every unknown layer black, and leaves the allowed layers and the rest alone", async () => {
  const d = desk({
    layers: [
      { monitor: "M1", level: 2, namespace: "bar", x: 0, y: 0, w: 1920, h: 40 },
      { monitor: "M1", level: 3, namespace: "stranger", x: 100, y: 500, w: 100, h: 50 },
    ],
  });
  let seen: Raster | undefined;
  const b = await open(d, { allowedLayers: ["bar"], encode: (image) => ((seen = image), Buffer.from("jpeg")) });
  const blank: Rect[] = [{ x: 300, y: 200, width: 60, height: 40 }];
  await b.capture(b.screen, blank, signal);
  const at = (x: number, y: number) => [...seen!.rgb.slice((y * seen!.width + x) * 3, (y * seen!.width + x) * 3 + 3)];
  assert.deepEqual(at(310, 210), [0, 0, 0], "the private window");
  assert.deepEqual(at(150, 520), [0, 0, 0], "the layer the owner did not allow");
  assert.deepEqual(at(500, 20), [200, 100, 50], "the allowed bar is left as it is");
  assert.deepEqual(at(700, 700), [200, 100, 50]);
  b.close();
});

test("with no list of allowed panels every top and overlay layer is painted black", async () => {
  const d = desk({ layers: [{ monitor: "M1", level: 2, namespace: "bar", x: 0, y: 0, w: 1920, h: 40 }] });
  let seen: Raster | undefined;
  const b = await open(d, { allowedLayers: undefined, encode: (image) => ((seen = image), Buffer.from("x")) });
  await b.capture(b.screen, [], signal);
  assert.deepEqual([...seen!.rgb.slice(0, 3)], [0, 0, 0]);
  b.close();
});

test("a layer that opens after the copy was taken is painted out too, because the copy may show it", async () => {
  const d = desk();
  let seen: Raster | undefined;
  const b = await open(d, { encode: (image) => ((seen = image), Buffer.from("x")) });
  d.desk.hook = (call, _i, desk) => {
    if (call.command === "grim") desk.layers.push({ monitor: "M1", level: 3, namespace: "popup", x: 800, y: 400, w: 100, h: 100 });
  };
  await b.capture(b.screen, [], signal);
  assert.deepEqual([...seen!.rgb.slice((450 * seen!.width + 850) * 3, (450 * seen!.width + 850) * 3 + 3)], [0, 0, 0]);
  b.close();
});

test("when the layers cannot be listed no screenshot is made", async () => {
  const d = desk();
  const b = await open(d);
  d.desk.fail = { "hyprctl -j layers": "no socket" };
  await assert.rejects(b.capture(b.screen, [], signal), /layers failed|no socket/);
  b.close();
});

test("the rectangles follow grim's image when it is a pixel off the layout size at a fractional scale", async () => {
  const d = desk({ monitors: [monitor({ name: "M1", focused: true, width: 480, height: 300, scale: 1.5 })], grimSize: { width: 321, height: 200 } });
  let seen: Raster | undefined;
  const b = await open(d, { encode: (image) => ((seen = image), Buffer.from("x")) });
  assert.deepEqual(b.screen, { width: 320, height: 200 });
  await b.capture({ width: 321, height: 200 }, [{ x: 160, y: 100, width: 40, height: 40 }], signal);
  const at = (x: number, y: number) => [...seen!.rgb.slice((y * seen!.width + x) * 3, (y * seen!.width + x) * 3 + 3)];
  assert.deepEqual(at(170, 110), [0, 0, 0]);
  assert.deepEqual(at(100, 50), [200, 100, 50]);
  b.close();
});

test("a screenshot is scaled to the size asked for, and a size that grim and the layout disagree on by more than a pixel is refused", async () => {
  const d = desk({ monitors: [monitor({ name: "M1", focused: true, width: 1000, height: 500 })] });
  let seen: Raster | undefined;
  const b = await open(d, { encode: (image) => ((seen = image), Buffer.from("x")) });
  await b.capture({ width: 500, height: 250 }, [], signal);
  assert.deepEqual({ width: seen!.width, height: seen!.height }, { width: 500, height: 250 });
  d.desk.grimSize = { width: 1010, height: 500 };
  await assert.rejects(b.capture({ width: 500, height: 250 }, [], signal), /layout size is 1000x500/);
  b.close();
});

// ---- input through the Backend

test("typed text, a secret included, never appears in an argument, and a blocked key never reaches wtype", async () => {
  const d = desk();
  const b = await open(d);
  const secret = "p@ss-w0rd -- 'quoted' $(id)";
  await b.type(secret, signal);
  await b.type("two\nlines", signal);
  await b.key("ctrl+s", signal);
  for (const bad of ["super+Return", "alt+F4", "ctrl+alt+Delete", "ctrl+w", "XF86PowerOff"]) await assert.rejects(b.key(bad, signal), Error, bad);
  const typed = inputCalls(d.calls);
  assert.deepEqual(typed.map((c) => c.args), [["-"], ["-"], ["-M", "ctrl", "-k", "s", "-m", "ctrl"]]);
  assert.equal(typed[0]!.input, secret);
  assert.equal(d.calls.some((c) => c.args.some((a) => a.includes("p@ss") || a.includes("lines") || a.includes("$(id)"))), false);
  b.close();
});

test("the owner's own binds block a key through the Backend, read from hyprctl on every press", async () => {
  const d = desk({ binds: [{ modmask: 0, key: "F9" }] });
  const b = await open(d);
  await assert.rejects(b.key("F9", signal), /key binds/);
  d.desk.binds = [];
  await b.key("F9", signal);
  assert.equal(inputCalls(d.calls).length, 1);
  b.close();
});

test("typing that is cut by the focus moving rejects with the same sentence as the X11 client", async () => {
  const d = desk({ clients: [client({ address: W1 }), client({ address: "0x9999", at: [900, 500] })] });
  let wtypes = 0;
  d.desk.hook = (call, _i, desk) => {
    if (call.command === "wtype" && ++wtypes === 1) desk.active = "0x9999";
  };
  const b = await open(d);
  await assert.rejects(b.type("x".repeat(TYPE_CHUNK * 2), signal), new RegExp(KEYBOARD_MOVED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(inputCalls(d.calls).length, 1);
  b.close();
});

test("a double click is two presses and a scroll is steps, through the Backend", async () => {
  const d = desk();
  const b = await open(d);
  await b.click({ x: 300, y: 300 }, "left", 2, signal);
  await b.scroll({ x: 300, y: 300 }, "down", 3, signal);
  await b.click({ x: 300, y: 300 }, "right", 1, signal);
  assert.deepEqual(inputCalls(d.calls).map((c) => c.args), [["pointer", "click", "left"], ["pointer", "click", "left"], ["pointer", "scroll", "45", "0"], ["pointer", "click", "right"]]);
  b.close();
});

test("an aborted action rejects with the signal's reason and releaseHeld lets go of the modifiers without typing a key", async () => {
  const d = desk();
  const b = await open(d);
  const control = new AbortController();
  control.abort(new Error("Stop everything"));
  await assert.rejects(b.key("ctrl+s", control.signal), /Stop everything/);
  await assert.rejects(b.type("x", control.signal), /Stop everything/);
  const releaseOnly = (a: string[]) => a.length > 0 && a.every((x, i) => (i % 2 === 0 ? x === "-m" : /^(shift|ctrl|alt|logo|altgr)$/.test(x)));
  assert.ok(inputCalls(d.calls).every((c) => releaseOnly(c.args)), "nothing was pressed or typed; at most a modifier was let go");
  await b.releaseHeld();
  const release = inputCalls(d.calls).at(-1);
  assert.equal(release!.command, "wtype");
  assert.ok(release!.args.every((a, i) => (i % 2 === 0 ? a === "-m" : /^(shift|ctrl|alt|logo|altgr)$/.test(a))));
  assert.equal(release!.input, undefined);
  b.close();
});

test("a refused locate names what it could not read, not typing or a pointer move", async () => {
  const d = desk({ layers: [{ monitor: "M1", level: 3, namespace: "menu", x: 0, y: 0, w: 10, h: 10 }] });
  const b = await open(d);
  await assert.rejects(b.keyboardTarget(signal), /^Error: the keyboard target cannot be read: menu is open/);
  await assert.rejects(b.windowAt({ x: 100, y: 100 }, signal), /^Error: the window there cannot be read: menu is open/);
  b.close();
});

test("a scroll and a key press are named in their own refusals, not as a click or typing", async () => {
  const d = desk();
  const b = await open(d);
  let reads = 0;
  d.desk.hook = (call, _i, desk) => {
    if (call.args.join(" ") === "-j activewindow" && ++reads === 2) desk.cursor = { x: 5, y: 5 };
  };
  await assert.rejects(b.scroll({ x: 300, y: 300 }, "down", 1, signal), /^Error: no scroll: the pointer moved/);
  d.desk.layers = [{ monitor: "M1", level: 3, namespace: "menu", x: 0, y: 0, w: 10, h: 10 }];
  await assert.rejects(b.key("Return", signal), /^Error: no key press: menu is open/);
  b.close();
});

test("an action stopped while it holds a modifier goes through the shared desktop and lets go of it, then rejects with the stop", async () => {
  const d = desk();
  const b = await open(d);
  const control = new AbortController();
  d.desk.hook = (call) => {
    if (call.command === "wtype" && call.args[0] === "-M") control.abort(new Error("Stop everything"));
  };
  const desktop = createDesktop(b, { home: "/nonexistent" });
  await assert.rejects(desktop.act({ type: "key", keys: "ctrl+s" }, control.signal), /Stop everything/);
  const wtypes = inputCalls(d.calls).map((c) => c.args);
  assert.deepEqual(wtypes[0], ["-M", "ctrl", "-k", "s", "-m", "ctrl"]);
  assert.ok(wtypes.some((a) => a.length > 0 && a.every((x, i) => (i % 2 === 0 ? x === "-m" : /^(shift|ctrl|alt|logo|altgr)$/.test(x)))), "the release came after the stop");
  b.close();
});

test("a key press that fails with a modifier down lets go of it before the error goes on, even when nothing was aborted", async () => {
  const d = desk();
  const b = await open(d);
  d.desk.fail = { "wtype -M": "wtype crashed" };
  await assert.rejects(b.key("ctrl+s", signal), /wtype crashed/);
  const calls = inputCalls(d.calls).map((c) => c.args);
  assert.deepEqual(calls[0], ["-M", "ctrl", "-k", "s", "-m", "ctrl"]);
  assert.ok(calls[1]!.every((a, i) => (i % 2 === 0 ? a === "-m" : /^(shift|ctrl|alt|logo|altgr)$/.test(a))), "the release followed");
  b.close();
});

test("layers are in layout pixels, so on a monitor that is not at the origin a bar refuses clicks and an unknown layer is painted where it is", async () => {
  const d = desk({
    monitors: [monitor({ name: "M0", x: 0, workspace: { id: 3, name: "3" } }), monitor({ name: "M1", x: -1920, y: 100, focused: true })],
    layers: [
      { monitor: "M1", level: 2, namespace: "bar", x: -1920, y: 100, w: 1920, h: 40 },
      { monitor: "M1", level: 3, namespace: "stranger", x: -1820, y: 600, w: 100, h: 50 },
    ],
    clients: [client({ address: W1, monitor: "M1", at: [-1900, 200], size: [800, 600] })],
  });
  let seen: Raster | undefined;
  const b = await open(d, { allowedLayers: ["bar"], encode: (image) => ((seen = image), Buffer.from("x")) });
  await b.capture(b.screen, [], signal);
  const at = (x: number, y: number) => [...seen!.rgb.slice((y * seen!.width + x) * 3, (y * seen!.width + x) * 3 + 3)];
  assert.deepEqual(at(150, 520), [0, 0, 0], "the unknown layer, at 100,500 of this monitor's pixels");
  assert.deepEqual(at(150, 20), [200, 100, 50], "the allowed bar is not painted");
  d.desk.layers = d.desk.layers.filter((l) => l.namespace === "bar"); // the stranger closes, and input is possible again
  await assert.rejects(b.click({ x: 300, y: 20 }, "left", 1, signal), /panel \(bar\)/);
  await b.click({ x: 300, y: 300 }, "left", 1, signal);
  assert.deepEqual(d.desk.cursor, { x: -1620, y: 400 });
  b.close();
});

test("grim is always asked for one pixel per layout pixel: without -s 1 it would draw the physical size", async () => {
  const d = desk({ monitors: [monitor({ name: "M1", focused: true, width: 1000, height: 500, scale: 2 })] });
  const b = await open(d, { encode: () => Buffer.from("x") });
  await b.capture(b.screen, [], signal);
  const grim = d.calls.find((c) => c.command === "grim")!;
  assert.deepEqual(grim.args.slice(0, 2), ["-s", "1"]);
  b.close();
});

test("a window's original title and class are matched too, so a page that renames itself stays blanked", async () => {
  const d = desk({ clients: [client({ address: W1 }), client({ address: "0x8800", at: [300, 300], title: "new tab", initialTitle: "my bank statement", class: "browser", initialClass: "bankapp" })] });
  const b = await open(d);
  assert.equal((await b.privateWindows(["bank statement"], signal)).size, 1);
  assert.equal((await b.privateWindows(["bankapp"], signal)).size, 1);
  assert.equal((await b.privateWindows(["new tab"], signal)).size, 1);
  b.close();
});

test("a monitor that does not say whether a scratchpad is open is not trusted", async () => {
  const d = desk();
  const real = d.exec;
  const exec: typeof real = async (c, a, i, sg) => {
    const out = await real(c, a, i, sg);
    if (c === "hyprctl" && a.join(" ") === "-j monitors") return Buffer.from(JSON.stringify(JSON.parse(out.toString()).map(({ specialWorkspace: _gone, ...rest }: Record<string, unknown>) => rest)));
    return out;
  };
  await assert.rejects(openHyprlandBackend({ exec, allowedLayers: [], watchMs: 0 }), /did not say whether a scratchpad/);
});

// ---- what belongs to phase 3

test("the stop key and the banner refuse with a sentence rather than pretend to work", async () => {
  const b = await open(desk());
  await assert.rejects(b.grabStopKey(() => {}), /no stop key yet/);
  await assert.rejects(b.showBanner("hi"), /no on-screen indicator yet/);
  b.close();
});

// ---- the whole module

test("only the six allowed tools run through the Backend, and no tool is named by a path or a shell", async () => {
  const d = desk({ layers: [{ monitor: "M1", level: 2, namespace: "bar", x: 0, y: 0, w: 1920, h: 40 }] });
  const b = await open(d, { allowedLayers: ["bar"] });
  await b.capture(b.screen, [], signal);
  await b.click({ x: 300, y: 300 }, "left", 2, signal);
  await b.move({ x: 1, y: 1 }, signal);
  await b.scroll({ x: 300, y: 300 }, "up", 1, signal);
  await b.type("a\nb", signal);
  await b.key("Tab", signal);
  await b.releaseHeld();
  await b.keyboardTarget(signal);
  await b.windowAt({ x: 300, y: 300 }, signal);
  await b.privateWindows(["x"], signal);
  assert.deepEqual(toolsUsed(d.calls), ["grim", "hyprctl", "wlrctl", "wtype"]);
  assert.equal(d.calls.some((c) => c.args.some((a) => /ydotool|uinput|run_command|\bsh\b|\bbash\b/.test(a))), false);
  b.close();
});

test("nothing about a particular desktop is built into the Hyprland client's source", () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = readdirSync(dir).filter((f) => /^(hyprland|image).*\.ts$/.test(f));
  assert.ok(files.includes("hyprland.ts") && files.includes("hyprland-backend.ts") && files.includes("hyprland-keys.ts") && files.includes("hyprland-probe.ts") && files.includes("image.ts"));
  const named = /\b(eDP-\d|DP-\d|HDMI-A-\d|quickshell|herdr|hyprland-desktop-notifications|waybar|eww|\.config\/hypr)/i;
  for (const f of files) {
    const text = readFileSync(join(dir, f), "utf8");
    assert.equal(named.test(text), false, `${f} names a particular desktop: ${named.exec(text)?.[0]}`);
  }
});
