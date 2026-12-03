import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, before, beforeEach, test as nodeTest } from "node:test";
import { LOCAL_OWNER } from "../../src/db/owner.ts";
import { aimOf, parseActionResult, type LaptopAction } from "../../src/devices/actions.ts";
import type { DeviceId } from "../../src/devices/devices.ts";
import { LinkError } from "../../src/devices/link.ts";
import { startLinkServer, type LinkServer } from "../../test/link-server.ts";
import { readPairing } from "../config.ts";
import { preflight } from "../preflight.ts";
import { inputStopped, pixel, startXev, startXvfb, until, xdotool, type Display, type Xev } from "./x.ts";

// These suites need Xvfb and xdotool, so on any other platform they skip. Windows has its own: windows-*.test.ts.
const LINUX = process.platform === "linux";
const test = (name: string, fn: () => Promise<void> | void): Promise<void> => nodeTest(name, { skip: !LINUX && "needs Linux with X11" }, fn);

// The client as its owner runs it, `node client/main.ts`, on a 1920 by 1080 Xvfb screen, against the server's real
// pairing and link routes. Input is checked in the log of an xev window that covers the screen.

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "main.ts");

type Client = { output(): string; exited: Promise<number | null>; process: ChildProcess };

function client(env: NodeJS.ProcessEnv, ...args: string[]): Client {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", MAIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (b: Buffer) => (out += b.toString()));
  child.stderr.on("data", (b: Buffer) => (out += b.toString()));
  return { output: () => out, exited: new Promise((r) => child.once("exit", (code) => r(code))), process: child };
}

let display: Display;
let server: LinkServer;
let home: string;
let env: NodeJS.ProcessEnv;
let xev: Xev;
let running: Client | undefined;

before(async () => {
  if (!LINUX) return;
  display = await startXvfb(1920, 1080);
});
after(async () => {
  if (!LINUX) return;
  await display.stop();
});
beforeEach(async () => {
  if (!LINUX) return;
  server = await startLinkServer();
  home = mkdtempSync(join(tmpdir(), "deorbital-client-"));
  env = { ...display.env, DEORBITAL_CLIENT_HOME: home };
  xev = await startXev(display.env, "1920x1080+0+0", "Event log");
});
afterEach(async () => {
  if (!LINUX) return;
  running?.process.kill();
  await running?.exited;
  running = undefined;
  await xev.stop();
  await server.stop();
  rmSync(home, { recursive: true, force: true });
});

/** Pairs with `client/main.ts pair`, starts `client/main.ts run`, and waits until the server has its stream. */
async function pairAndRun(): Promise<DeviceId> {
  const pairing = client(env, "pair", server.base, await server.pairingCode(), "--name", "Test laptop");
  assert.equal(await pairing.exited, 0, pairing.output());
  assert.match(pairing.output(), /Paired as "Test laptop"/);
  const id = readPairing(home)!.deviceId as DeviceId;
  running = client(env, "run");
  await until(() => server.link.connection(id) !== undefined, `the client connected:\n${running!.output()}`);
  return id;
}

/** The xev window that covers the screen, as the laptop describes it. */
const eventLog = () => ({ id: xev.id, title: "Event log", class: "Xev", program: "" });
const actStep = (action: LaptopAction) => ({ type: "act", action, allowed: [{ app: "Xev" }], approved: aimOf(action) ? eventLog() : null });

const typedA = (): number => xev.events("KeyPress").filter((e) => e.key === "a").length;

/** Starts a long run of typing through the link and waits until keys are arriving. The action is still running. */
async function startTyping(id: DeviceId): Promise<{ typing: Promise<unknown> }> {
  await xdotool(display.env, "mousemove", "800", "600"); // with no window manager, keys go to the window under the mouse
  const typing = server.link.session(LOCAL_OWNER, id).act(actStep({ type: "type", text: "a".repeat(500) }));
  typing.catch(() => {}); // each test asserts how it ends
  await until(() => typedA() >= 5, "keys arrive in the xev window");
  return { typing }; // wrapped, so awaiting this function does not wait for the typing
}

/** Fails unless the typing stopped part way, for good, with no key left held down. */
async function typingStopped(opts: Parameters<typeof inputStopped>[1] = { pairs: true }): Promise<void> {
  await inputStopped(xev, opts);
  assert.ok(typedA() < 500, `the typing did not finish (${typedA()} of 500 keys)`);
}

test("the client refuses to start on Wayland, as root, without its tools, or unpaired, and says what to do", async () => {
  const wayland = client({ ...env, WAYLAND_DISPLAY: "wayland-0" }, "run");
  assert.equal(await wayland.exited, 1);
  assert.match(wayland.output(), /This is a Wayland session\..*only runs on X11.*pick an X11 session/s);

  const noTools = client({ ...env, PATH: "/nonexistent" }, "run");
  assert.equal(await noTools.exited, 1);
  assert.match(noTools.output(), /needs xdotool and ImageMagick, and `xdotool`, `import`, `convert` is not installed\. On Debian or Ubuntu: sudo apt install xdotool imagemagick/);

  writeFileSync(join(home, "device.json"), "{ cut sh");
  const damaged = client(env, "run");
  assert.equal(await damaged.exited, 1);
  assert.match(damaged.output(), /device\.json is damaged\. Pair this laptop again/);
  const repaired = client(env, "pair", server.base, await server.pairingCode());
  assert.equal(await repaired.exited, 0, repaired.output());
  assert.match(repaired.output(), /device\.json is damaged\. Pairing replaces it\./);
  assert.ok(readPairing(home)?.secret, "pairing over a damaged file saved the new key");
  rmSync(join(home, "device.json"));

  const unpaired = client(env, "run");
  assert.equal(await unpaired.exited, 1);
  assert.match(unpaired.output(), /not paired yet\. Make a pairing code on Deorbital's Devices page/);

  assert.match(preflight(display.env, 0).join(" "), /Do not run the client as root/, "a process run as root is refused (tests cannot run as root, so this calls the check)");
  assert.deepEqual(preflight(display.env, 1000), [], "the test display passes every check");
  assert.match(preflight({ ...display.env, DISPLAY: "otherhost:0" }, 1000).join(), /not a local X display/);
});

test("pair, connect with the platform and screen size, show the banner, and carry out a screenshot and a click", async () => {
  const id = await pairAndRun();
  assert.deepEqual(server.link.connection(id), { platform: "Linux X11", screen: { width: 1920, height: 1080 } });
  const listed = (await (await server.owner("GET", "/api/devices")).json()) as { devices: { name: string; platform: string; connection: unknown }[] };
  assert.deepEqual(
    listed.devices.map((d) => [d.name, d.platform, d.connection]),
    [["Test laptop", "Linux X11", { platform: "Linux X11", screen: { width: 1920, height: 1080 } }]],
  );

  const session = server.link.session(LOCAL_OWNER, id);
  const shot = parseActionResult(await session.act(actStep({ type: "screenshot" })));
  assert.ok(shot.ok, JSON.stringify(shot));
  assert.deepEqual([shot.screenshot.width, shot.screenshot.height], [1280, 720]);
  const banner = await pixel(display.env, shot.screenshot.data, 470, 6); // left of its text
  assert.ok(banner.r > 140 && banner.r > banner.g + 80 && banner.r > banner.b + 80, `the red remote-control banner is on screen, top middle: ${JSON.stringify(banner)}`);
  assert.ok((await pixel(display.env, shot.screenshot.data, 640, 360)).g > 200, "the rest of the screen shows the white xev window");

  const clicked = parseActionResult(await session.act(actStep({ type: "click", x: 640, y: 360 })));
  assert.ok(clicked.ok, JSON.stringify(clicked));
  assert.deepEqual(
    xev.events("ButtonPress").map((e) => [e.root, e.button]),
    [[{ x: 960, y: 540 }, 1]],
    "the click reached the window at the screen point under the screenshot point",
  );
  const onBanner = parseActionResult(await session.act(actStep({ type: "click", x: 640, y: 5 })));
  assert.ok(onBanner.ok);
  assert.deepEqual(xev.events("ButtonPress").at(-1)?.root, { x: 960, y: 8 }, "a click on the banner goes through it to the window under it");

  assert.deepEqual(await session.act({ type: "ping" }), { pong: true }, "the Devices page's check still works");
  const bad = parseActionResult(await session.act(actStep({ type: "click", x: 1, y: 1, button: "back" } as unknown as LaptopAction)));
  assert.deepEqual(bad, { ok: false, error: "not a valid action: button must be one of left, right, middle" });
  assert.match(running!.output(), /Doing \{"type":"click","x":640,"y":360\}/, "the owner can read each action in the terminal");

  const located = await session.act({ type: "locate", aim: { x: 640, y: 360 } });
  assert.deepEqual(located, { ok: true, target: eventLog() }, "the server can ask which window an action would reach");
  const outside = parseActionResult(await session.act({ type: "act", action: { type: "click", x: 640, y: 360 }, allowed: [{ app: "firefox" }], approved: eventLog() }));
  assert.equal(outside.ok, false, "the laptop refuses an app the bot may not use, whatever the server asked");
  assert.equal(xev.events("ButtonPress").length, 2);

  await xdotool(display.env, "mousemove", "800", "600");
  const secret = parseActionResult(await session.act(actStep({ type: "type_secret", text: "s3cret" })));
  assert.ok(secret.ok);
  assert.match(running!.output(), /Doing \{"type":"type_secret","text":"\(hidden\)"\}/);
  assert.ok(!running!.output().includes("s3cret"), "the client never prints a secret's value");
});

test("the kill switch calls off the running action, and the client stays connected for the next one", async () => {
  const id = await pairAndRun();
  const { typing } = await startTyping(id);
  const res = await server.owner("POST", "/api/devices/stop");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { stoppedActions: 1, deniedApprovals: 0, laptopsTold: 1 });
  await assert.rejects(typing, (err: Error) => err instanceof LinkError && err.code === "stopped");
  await typingStopped();
  await until(() => running!.output().includes("Deorbital said stop"), "the client says the server stopped it");

  assert.ok(server.link.connection(id), "still connected");
  const shot = parseActionResult(await server.link.session(LOCAL_OWNER, id).act(actStep({ type: "screenshot" })));
  assert.ok(shot.ok, "a new action works after the stop");
});

test("the stop hotkey calls off the running action, removes the banner and ends the client", async () => {
  const id = await pairAndRun();
  const { typing } = await startTyping(id);
  await xdotool(display.env, "key", "ctrl+alt+shift+Escape");
  assert.equal(await running!.exited, 0, running!.output());
  assert.match(running!.output(), /Stopped with Ctrl\+Alt\+Shift\+Esc\./);
  // While the client holds the keyboard for its stop key, a key's press or its release can go to the client instead
  // of the window, so the window's presses and releases need not pair up. A key left down would still repeat.
  await typingStopped({ pairs: false });
  await assert.rejects(typing, (err: Error) => err instanceof LinkError && err.code === "offline");
  await until(() => server.link.connection(id) === undefined, "the server sees the laptop go");
  assert.equal(xev.events("KeyPress").filter((e) => e.key === "Escape").length, 0, "the hotkey went to the client, not to the window");
  await assert.rejects(xdotool(display.env, "search", "--name", "Deorbital remote control"), "the banner is gone");
});

test("a dropped stream calls off the running action and ends the client", async () => {
  const id = await pairAndRun();
  const { typing } = await startTyping(id);
  server.dropStreams();
  assert.equal(await running!.exited, 1, running!.output());
  assert.match(running!.output(), /The client stopped\.|closed the link/);
  await typingStopped();
  await assert.rejects(typing, (err: Error) => err instanceof LinkError && err.code === "offline");
});
