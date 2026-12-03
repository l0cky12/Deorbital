import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { HYPRLAND_PLATFORM, isHyprland } from "../backend.ts";
import { writePairing } from "../config.ts";
import { preflight } from "../preflight.ts";

// Whether this runs inside a Hyprland session is decided by the session's own signature and the tools on the PATH, so
// these use fake tools in a temporary directory and run on any Linux, with or without Hyprland.

const test = (name: string, fn: () => Promise<void> | void): Promise<void> => nodeTest(name, { skip: process.platform !== "linux" && "needs Linux" }, fn);
const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "main.ts");

/** A directory of programs that exist and do nothing, or print what `body` says. */
function toolDir(tools: Record<string, string>): { dir: string; done(): void } {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-tools-"));
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const HYPR = { HYPRLAND_INSTANCE_SIGNATURE: "abc123_1_2" };
const ALL = { hyprctl: "", grim: "", wtype: "", wlrctl: "" };

test("a Hyprland session with its four tools passes, with no X tools and with or without an X display for XWayland", () => {
  const tools = toolDir(ALL);
  try {
    assert.deepEqual(preflight({ ...HYPR, PATH: tools.dir, WAYLAND_DISPLAY: "wayland-1", XDG_SESSION_TYPE: "wayland" }, 1000), []);
    assert.deepEqual(preflight({ ...HYPR, PATH: tools.dir, WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":1" }, 1000), []);
    assert.deepEqual(preflight({ ...HYPR, PATH: tools.dir }, 1000), [], "even a unit that has not got the Wayland variables yet is not refused here");
  } finally {
    tools.done();
  }
});

test("a missing tool is one sentence that names it and says how to get it, and several are one sentence", () => {
  for (const missing of ["hyprctl", "grim", "wtype", "wlrctl"]) {
    const tools = toolDir(Object.fromEntries(Object.entries(ALL).filter(([name]) => name !== missing)));
    try {
      const problems = preflight({ ...HYPR, PATH: tools.dir }, 1000);
      assert.equal(problems.length, 1);
      assert.match(problems[0]!, new RegExp(`needs \`${missing}\`, and it is not installed\\. On Arch: sudo pacman -S`));
    } finally {
      tools.done();
    }
  }
  const none = toolDir({});
  try {
    const problems = preflight({ ...HYPR, PATH: none.dir }, 1000);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /needs `hyprctl`, `grim`, `wtype`, `wlrctl`, and they are not installed/);
  } finally {
    none.done();
  }
});

test("root is still refused on Hyprland, with its own sentence", () => {
  const tools = toolDir(ALL);
  try {
    const problems = preflight({ ...HYPR, PATH: tools.dir }, 0);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /Do not run the client as root/);
  } finally {
    tools.done();
  }
});

test("a Wayland session that is not Hyprland is refused and says so, whatever tools are installed", () => {
  const tools = toolDir({ ...ALL, xdotool: "", import: "", convert: "" });
  try {
    const problems = preflight({ PATH: tools.dir, WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland" }, 1000);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /This is a Wayland session\. It is not Hyprland, and this client only runs on X11 and on Hyprland/);
    assert.match(problems[0]!, /pick an X11 session/);
  } finally {
    tools.done();
  }
});

test("an X11 session is judged as before and never asks for Hyprland's tools", () => {
  const tools = toolDir({ xdotool: "", import: "", convert: "" });
  try {
    assert.deepEqual(preflight({ PATH: tools.dir, DISPLAY: ":0" }, 1000), []);
    assert.match(preflight({ PATH: "/nonexistent", DISPLAY: ":0" }, 1000).join(" "), /needs xdotool and ImageMagick/);
  } finally {
    tools.done();
  }
});

test("a session is Hyprland only when it carries the signature, and the platform name is Linux Hyprland", () => {
  assert.equal(isHyprland({ HYPRLAND_INSTANCE_SIGNATURE: "x" }), true);
  assert.equal(isHyprland({ HYPRLAND_INSTANCE_SIGNATURE: "" }), false);
  assert.equal(isHyprland({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "Hyprland" }), false, "the desktop's name is not the signature");
  assert.equal(HYPRLAND_PLATFORM, "Linux Hyprland");
});

// ---- the client as its owner runs it

/** Runs `node client/main.ts`, and returns its output and exit code. */
function main(env: NodeJS.ProcessEnv, ...args: string[]): Promise<{ output: string; code: number | null }> {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", MAIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (b: Buffer) => (output += b));
  child.stderr.on("data", (b: Buffer) => (output += b));
  return new Promise((resolve) => child.on("exit", (code) => resolve({ output, code })));
}

/** A `hyprctl` that answers like one monitor showing the sandbox, so the client can open its Hyprland backend. */
const MONITOR = JSON.stringify([
  { id: 0, name: "TEST-1", width: 2560, height: 1440, scale: 1.25, x: -2048, y: 10, transform: 0, activeWorkspace: { name: "deorbital-sandbox" }, specialWorkspace: { name: "" }, focused: true, disabled: false, mirrorOf: "none" },
]);
const FAKE_HYPRCTL = `case "$*" in
  "-j monitors") echo '${MONITOR}' ;;
  "-j binds") echo '[]' ;;
  *) echo '{}' ;;
esac`;

test("run on Hyprland gets past preflight, opens the Hyprland backend for the monitor it found, and stops at the stop key that phase 3 builds", async () => {
  const tools = toolDir({ ...ALL, hyprctl: FAKE_HYPRCTL });
  const home = mkdtempSync(join(tmpdir(), "deorbital-home-"));
  try {
    writePairing(home, { server: "http://127.0.0.1:1", deviceId: "dev", name: "Test", secret: "s", sentSeq: 0, takenSeq: 0 });
    const env = { ...HYPR, PATH: tools.dir, DEORBITAL_CLIENT_HOME: home, HOME: home };
    const run = await main(env, "run");
    assert.equal(run.code, 1);
    assert.match(run.output, /No layers are chosen as never taking the keyboard yet, so every click and key will be refused/);
    assert.match(run.output, /no stop key yet/, "past preflight and the backend, then the stop key refusal");
    assert.doesNotMatch(run.output, /X display|xdotool|Wayland session/);

    const empty = toolDir({});
    const bare = await main({ ...env, PATH: empty.dir }, "run");
    empty.done();
    assert.equal(bare.code, 1);
    assert.match(bare.output, /needs `hyprctl`, `grim`, `wtype`, `wlrctl`, and they are not installed/);

    const chosen = await main({ ...env, DEORBITAL_ALLOWED_LAYERS: "" }, "run");
    assert.doesNotMatch(chosen.output, /No layers are chosen/);
  } finally {
    tools.done();
    rmSync(home, { recursive: true, force: true });
  }
});

test("run says why when Hyprland is the session but the sandbox is not showing on the monitor", async () => {
  const other = MONITOR.replace("deorbital-sandbox", "7");
  const tools = toolDir({ ...ALL, hyprctl: FAKE_HYPRCTL.replace(MONITOR, other) });
  const home = mkdtempSync(join(tmpdir(), "deorbital-home-"));
  try {
    writePairing(home, { server: "http://127.0.0.1:1", deviceId: "dev", name: "Test", secret: "s", sentSeq: 0, takenSeq: 0 });
    const run = await main({ ...HYPR, PATH: tools.dir, DEORBITAL_CLIENT_HOME: home, HOME: home, DEORBITAL_ALLOWED_LAYERS: "" }, "run");
    assert.equal(run.code, 1);
    assert.match(run.output, /not on screen: TEST-1 is showing workspace 7, not the sandbox workspace deorbital-sandbox/);
  } finally {
    tools.done();
    rmSync(home, { recursive: true, force: true });
  }
});

test("pair on Hyprland claims the platform Linux Hyprland, and on X11 still Linux X11", async () => {
  const claims: unknown[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      claims.push(JSON.parse(body));
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ device: { id: "d1", name: "Test laptop" }, secret: "secret" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const home = mkdtempSync(join(tmpdir(), "deorbital-home-"));
  mkdirSync(home, { recursive: true });
  try {
    const hypr = await main({ ...HYPR, PATH: "/nonexistent", DEORBITAL_CLIENT_HOME: home, HOME: home }, "pair", base, "CODE-1234", "--name", "Test laptop");
    assert.equal(hypr.code, 0, hypr.output);
    const x11 = await main({ PATH: "/nonexistent", DISPLAY: ":0", DEORBITAL_CLIENT_HOME: home, HOME: home }, "pair", base, "CODE-1234", "--name", "Test laptop");
    assert.equal(x11.code, 0, x11.output);
    assert.deepEqual(claims.map((c) => (c as { platform: string }).platform), ["Linux Hyprland", "Linux X11"]);
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});
