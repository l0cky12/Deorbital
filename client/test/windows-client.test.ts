import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, before, beforeEach, test as nodeTest } from "node:test";
import { LOCAL_OWNER } from "../../src/db/owner.ts";
import { aimOf, parseActionResult, type LaptopAction, type Target } from "../../src/devices/actions.ts";
import type { DeviceId } from "../../src/devices/devices.ts";
import { LinkError } from "../../src/devices/link.ts";
import { startLinkServer, type LinkServer } from "../../test/link-server.ts";
import { readPairing } from "../config.ts";
import { shotSize } from "../desktop.ts";
import { preflight } from "../preflight.ts";
import { heldKeys, pixels, poll, quiet, screenPointOf, startLogWindow, startOwner, until, type Helper, type LogWindow } from "./win.ts";

// The client as its owner runs it, `node client/main.ts`, on this laptop's real screen, against the server's real
// pairing and link routes. Input is checked in the log of a window that covers the screen. Moves the real mouse.

const WINDOWS = process.platform === "win32";
const test = (name: string, fn: () => Promise<void> | void): Promise<void> => nodeTest(name, { skip: !WINDOWS && "needs Windows" }, fn);

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "main.ts");

type Client = { output(): string; exited: Promise<number | null>; process: ChildProcess };

function client(env: NodeJS.ProcessEnv, ...args: string[]): Client {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", MAIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let out = "";
  child.stdout.on("data", (b: Buffer) => (out += b.toString()));
  child.stderr.on("data", (b: Buffer) => (out += b.toString()));
  return { output: () => out, exited: new Promise((r) => child.once("exit", (code) => r(code))), process: child };
}

let server: LinkServer;
let home: string;
let env: NodeJS.ProcessEnv;
let log: LogWindow;
let owner: Helper;
let running: Client | undefined;

before(async () => {
  if (!WINDOWS) return;
  owner = await startOwner();
});
after(() => {
  if (!WINDOWS) return;
  owner.close();
});
beforeEach(async () => {
  if (!WINDOWS) return;
  server = await startLinkServer();
  home = mkdtempSync(join(tmpdir(), "deorbital-client-"));
  env = { ...process.env, DEORBITAL_CLIENT_HOME: home };
  log = await startLogWindow({ title: "Event log" });
  const { title, class: cls, program } = (await owner.request("describe", { window: log.hwnd })) as { title: string; class: string; program: string };
  eventLog = { title, class: cls, program };
});
afterEach(async () => {
  if (!WINDOWS) return;
  running?.process.kill();
  await running?.exited;
  running = undefined;
  await log.stop();
  await server.stop();
  rmSync(home, { recursive: true, force: true });
});

const screen = (): { width: number; height: number } => ({ width: owner.ready.screen.width, height: owner.ready.screen.height });
const bannerRects = async (): Promise<unknown[]> => ((await owner.request("windows", { rules: ["Deorbital remote control"] })) as { windows: unknown[] }).windows;

/** Pairs with `client/main.ts pair`, starts `client/main.ts run`, and waits until the server has its stream. */
async function pairAndRun(): Promise<DeviceId> {
  const pairing = client(env, "pair", server.base, await server.pairingCode(), "--name", "Test laptop");
  assert.equal(await pairing.exited, 0, pairing.output());
  assert.match(pairing.output(), /Paired as "Test laptop"/);
  const id = readPairing(home)!.deviceId as DeviceId;
  running = client(env, "run");
  await until(() => server.link.connection(id) !== undefined, `the client connected:\n${running!.output()}`, 30_000);
  return id;
}

/** The log window as the laptop describes it, which is what the server approves and the allowed app rule names. */
let eventLog: Target;
const actStep = (action: LaptopAction) => ({ type: "act", action, allowed: [{ app: "powershell" }], approved: aimOf(action) ? eventLog : null });

const typedA = (): number => log.events("char").filter((e) => e.code === 0x61).length;

/** Starts a long run of typing through the link and waits until keys are arriving. The action is still running. */
async function startTyping(id: DeviceId): Promise<{ typing: Promise<unknown> }> {
  await owner.request("click", { x: 5, y: 5, button: "left", count: 1 }); // the log window holds the keyboard
  await poll(() => (log.events("mousedown").length > 0 ? true : undefined), "the log window took the owner's click");
  const typing = server.link.session(LOCAL_OWNER, id).act(actStep({ type: "type", text: "a".repeat(500) }));
  typing.catch(() => {}); // each test asserts how it ends
  await until(() => typedA() >= 5, "keys arrive in the log window");
  return { typing }; // wrapped, so awaiting this function does not wait for the typing
}

/** Fails unless the typing stopped part way, for good, with no key left held down. */
async function typingStopped(opts: { pairs: boolean } = { pairs: true }): Promise<void> {
  await quiet(log);
  assert.ok(typedA() < 500, `the typing did not finish (${typedA()} of 500 keys)`);
  if (opts.pairs) assert.equal(log.events("keydown").length, log.events("keyup").length, "every key pressed was let go");
  assert.deepEqual(heldKeys(log), []);
}

test("the client refuses to start without PowerShell or pairing, on another platform, and says what to do", async () => {
  assert.deepEqual(preflight(process.env, -1, "win32"), [], "this laptop passes the check");
  assert.match(preflight({ ...process.env, SystemRoot: join(home, "nowhere") }, -1, "win32").join(" "), /needs Windows PowerShell, which Windows 10 and 11 include, and it is not at /);
  assert.match(preflight({}, 1000, "darwin").join(" "), /runs on Linux with X11 and on Windows, and this is darwin/);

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
});

test("the client keeps its home in %APPDATA% unless told otherwise", async () => {
  const { clientHome } = await import("../config.ts");
  assert.equal(clientHome({ APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, "win32"), join("C:\\Users\\me\\AppData\\Roaming", "deorbital-client"));
  assert.equal(clientHome({ APPDATA: "C:\\x", DEORBITAL_CLIENT_HOME: "D:\\here" }, "win32"), "D:\\here");
  assert.equal(clientHome({ XDG_CONFIG_HOME: "/c" }, "linux"), join("/c", "deorbital-client"));
});

test("pair, connect with the platform, screen size and scale, show the banner, and carry out a screenshot and a click", async () => {
  const id = await pairAndRun();
  const { width, height } = screen();
  const hello = { platform: "Windows", screen: { width, height }, scale: owner.ready.scale };
  assert.deepEqual(server.link.connection(id), hello);
  const listed = (await (await server.owner("GET", "/api/devices")).json()) as { devices: { name: string; platform: string; connection: unknown }[] };
  assert.deepEqual(
    listed.devices.map((d) => [d.name, d.platform, d.connection]),
    [["Test laptop", "Windows", hello]],
  );
  assert.match(running!.output(), new RegExp(`Screen ${width} × ${height} at ${Math.round(owner.ready.scale * 100)}%`));

  const session = server.link.session(LOCAL_OWNER, id);
  const shot = shotSize({ width, height });
  const result = parseActionResult(await session.act(actStep({ type: "screenshot" })));
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual([result.screenshot.width, result.screenshot.height], [shot.width, shot.height]);
  const [banner] = (await bannerRects()) as { x: number; y: number; width: number; height: number }[];
  assert.ok(banner, "the banner is a window on screen");
  assert.ok(banner.y <= 1 && Math.abs(banner.x + banner.width / 2 - width / 2) <= 2, `top middle: ${JSON.stringify(banner)}`);
  const leftOfText = { x: Math.floor(((banner.x + 8) * shot.width) / width), y: Math.floor(((banner.y + banner.height / 2) * shot.height) / height) };
  const [red, white] = await pixels(result.screenshot.data, [leftOfText, { x: Math.floor(shot.width / 2), y: Math.floor(shot.height / 2) }]);
  assert.ok(red!.r > 140 && red!.r > red!.g + 80 && red!.r > red!.b + 80, `the red remote-control banner is on screen: ${JSON.stringify(red)}`);
  assert.ok(white!.g > 230, `the rest of the screen shows the white log window: ${JSON.stringify(white)}`);

  const where = (x: number, y: number): { x: number; y: number } => {
    const p = screenPointOf({ x, y }, { width, height }, shot);
    return { x: log.bounds.x + p.x, y: log.bounds.y + p.y };
  };
  const clicked = parseActionResult(await session.act(actStep({ type: "click", x: 640, y: 360 })));
  assert.ok(clicked.ok, JSON.stringify(clicked));
  assert.deepEqual(
    log.events("mousedown").map((e) => [e.x, e.y, e.button]),
    [[where(640, 360).x, where(640, 360).y, "left"]],
    "the click reached the window at the screen point under the screenshot point",
  );
  const onBanner = parseActionResult(await session.act(actStep({ type: "click", x: Math.floor(shot.width / 2), y: 3 })));
  assert.ok(onBanner.ok);
  const last = log.events("mousedown").at(-1)!;
  assert.deepEqual([last.x, last.y], [where(Math.floor(shot.width / 2), 3).x, where(Math.floor(shot.width / 2), 3).y], "a click on the banner goes through it to the window under it");

  assert.deepEqual(await session.act({ type: "ping" }), { pong: true }, "the Devices page's check still works");
  const bad = parseActionResult(await session.act(actStep({ type: "click", x: 1, y: 1, button: "back" } as unknown as LaptopAction)));
  assert.deepEqual(bad, { ok: false, error: "not a valid action: button must be one of left, right, middle" });
  assert.match(running!.output(), /Doing \{"type":"click","x":640,"y":360\}/, "the owner can read each action in the terminal");

  const located = await session.act({ type: "locate", aim: { x: 640, y: 360 } });
  assert.deepEqual(located, { ok: true, target: eventLog }, "the server can ask which window an action would reach");
  const outside = parseActionResult(await session.act({ type: "act", action: { type: "click", x: 640, y: 360 }, allowed: [{ app: "firefox" }], approved: eventLog }));
  assert.equal(outside.ok, false, "the laptop refuses an app the bot may not use, whatever the server asked");
  assert.equal(log.events("mousedown").length, 2);

  await owner.request("click", { x: 5, y: 5, button: "left", count: 1 }); // the log window holds the keyboard
  const secret = parseActionResult(await session.act(actStep({ type: "type_secret", text: "s3cret" })));
  assert.ok(secret.ok, JSON.stringify(secret));
  assert.deepEqual(log.events("char").map((e) => e.code), [0x73, 0x33, 0x63, 0x72, 0x65, 0x74], "the secret arrived as typed");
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
  assert.equal((await bannerRects()).length, 1, "the banner is up");
  const { typing } = await startTyping(id);
  await owner.request("keys", { vks: [0x11, 0x12, 0x10, 0x1b] }); // Ctrl+Alt+Shift+Esc, pressed by the owner
  assert.equal(await running!.exited, 0, running!.output());
  assert.match(running!.output(), /Stopped with Ctrl\+Alt\+Shift\+Esc\./);
  // The hotkey takes the Escape press for the client, so the window's presses and releases need not pair up. A key
  // left down would still show in the held keys.
  await typingStopped({ pairs: false });
  await assert.rejects(typing, (err: Error) => err instanceof LinkError && err.code === "offline");
  await until(() => server.link.connection(id) === undefined, "the server sees the laptop go");
  assert.equal(log.events("keydown").filter((e) => e.vk === 0x1b).length, 0, "the hotkey went to the client, not to the window");
  await until(async () => (await bannerRects()).length === 0, "the banner is gone");
});

test("a dropped stream calls off the running action and ends the client", async () => {
  const id = await pairAndRun();
  const { typing } = await startTyping(id);
  server.dropStreams();
  assert.equal(await running!.exited, 1, running!.output());
  assert.match(running!.output(), /The client stopped\.|closed the link/);
  await typingStopped();
  await assert.rejects(typing, (err: Error) => err instanceof LinkError && err.code === "offline");
  await until(async () => (await bannerRects()).length === 0, "the banner is gone");
});
