// The Deorbital laptop client for Linux on X11 or Hyprland, and for Windows. Node 22.18 or newer, no npm packages.
//   node client/main.ts pair <server URL> <pairing code> [--name <laptop name>]
//   node client/main.ts run
import { accessSync, constants, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { InvalidAction, parseStep, type ActionResult, type LocateResult } from "../src/devices/actions.ts";
import { clientHome, ensureNeverCapture, neverCaptureFile, readPairing, writePairing, type Pairing } from "./config.ts";
import { HYPRLAND_PLATFORM, isHyprland, LINUX_PLATFORM, STOP_KEY_NAME, WINDOWS_PLATFORM, type Backend } from "./backend.ts";
import { createDesktop } from "./desktop.ts";
import { createLinkClient, LinkClientError, type ServerMessage } from "./link.ts";
import { openHyprlandBackend } from "./hyprland-backend.ts";
import { readHyprlandConfig } from "./hyprland-config.ts";
import { x11Backend } from "./linux.ts";
import { preflight } from "./preflight.ts";
import { openWindowsBackend } from "./windows.ts";
import { createSteps, stepInWords } from "./steps.ts";
import { connectX11 } from "./x11.ts";

/** The platform name the server shows for this laptop: Windows, Linux Hyprland or Linux X11. */
const PLATFORM = process.platform === "win32" ? WINDOWS_PLATFORM : isHyprland(process.env) ? HYPRLAND_PLATFORM : LINUX_PLATFORM;
const USAGE = `Usage:
  node client/main.ts pair <server URL> <pairing code> [--name <laptop name>]
  node client/main.ts run`;

const say = (line: string): void => console.log(`[deorbital] ${line}`);

function fail(message: string): never {
  console.error(`[deorbital] ${message}`);
  process.exit(1);
}

/** `fn`'s value, or the owner reads its error as one sentence and the client exits. */
function orFail<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    fail((err as Error).message);
  }
}

async function pair(args: string[]): Promise<void> {
  const { values, positionals } = orFail(() => parseArgs({ args, options: { name: { type: "string" } }, allowPositionals: true }));
  if (process.getuid?.() === 0) fail("Do not pair as root. Pair as the user who will run the client.");
  const [server, code] = positionals;
  if (!server || !code || positionals.length > 2) fail(USAGE);
  let base: URL;
  try {
    base = new URL(server);
  } catch {
    fail(`${server} is not a URL. Give the address you open Deorbital at, such as https://deorbital.example.ts.net`);
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") fail("The server URL must start with https:// or http://.");
  if (base.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)) {
    say("Warning: this server is not on HTTPS, so the laptop's key crosses the network unencrypted. Put Deorbital behind Tailscale Serve or Caddy.");
  }
  const home = clientHome();
  orFail(() => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    accessSync(home, constants.W_OK); // before the claim, which uses up the code and returns the key only once
  });
  let earlier: Pairing | undefined;
  try {
    earlier = readPairing(home);
  } catch (err) {
    if (!(err as Error).message.endsWith("is damaged. Pair this laptop again to replace it.")) fail((err as Error).message);
    say(`${(err as Error).message.replace(/ Pair .*/, "")} Pairing replaces it.`);
  }
  const name = values.name ?? hostname();
  const res = await fetch(new URL("/api/devices/claim", base), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, name, platform: PLATFORM }),
  }).catch((err: Error) => fail(`Cannot reach ${base.origin}: ${err.cause ?? err.message}`));
  const body = (await res.json().catch(() => ({}))) as { device?: { id: string; name: string }; secret?: string; error?: string };
  if (res.status !== 201 || !body.device || !body.secret) fail(`The server did not pair this laptop (${res.status}): ${body.error ?? "no reason given"}`);

  writePairing(home, { server: base.origin, deviceId: body.device.id, name: body.device.name, secret: body.secret, sentSeq: 0, takenSeq: 0 });
  ensureNeverCapture(home);
  say(`Paired as "${body.device.name}". The key is saved in ${home}, readable by you only.`);
  if (earlier) say(`This replaced the earlier pairing as "${earlier.name}". Revoke that one on the Devices page.`);
  say(`Windows the bot must never see go in ${neverCaptureFile(home)}.`);
  say("Start the client with: node client/main.ts run");
}

/** This platform's backend. Rejects with the reason, for the owner, when it cannot open. */
async function openBackend(home: string): Promise<Backend> {
  switch (process.platform) {
    case "linux": {
      if (!isHyprland(process.env)) return x11Backend(await connectX11(process.env), process.env);
      const config = readHyprlandConfig(home);
      if (config.allowedLayers === undefined) {
        say("No layers are chosen as never taking the keyboard yet, so every click and key will be refused until they are. Set them in hyprland.json or with DEORBITAL_ALLOWED_LAYERS.");
      }
      return openHyprlandBackend(config);
    }
    case "win32":
      return openWindowsBackend(process.env);
    default:
      throw new Error(`This client runs on Linux with X11 or Hyprland and on Windows, and this is ${process.platform}.`);
  }
}

async function run(): Promise<number> {
  const problems = preflight(process.env, process.getuid?.() ?? -1);
  if (problems.length > 0) fail(problems.join("\n[deorbital] "));
  const home = clientHome();
  const pairing = orFail(() => readPairing(home));
  if (!pairing) fail("This laptop is not paired yet. Make a pairing code on Deorbital's Devices page, then run: node client/main.ts pair <server URL> <code>");

  const backend = await openBackend(home).catch((err: Error) => fail(err.message));
  const session = new AbortController();
  let current: AbortController | undefined;
  let handling: Promise<void> = Promise.resolve();
  let ended: (outcome: { message: string; code: number }) => void = () => {};
  const outcome = new Promise<{ message: string; code: number }>((resolve) => (ended = resolve));
  const end = (message: string, code: number): void => {
    if (session.signal.aborted) return;
    current?.abort();
    session.abort();
    ended({ message, code });
  };

  await backend.grabStopKey(() => end(`Stopped with ${STOP_KEY_NAME}.`, 0)).catch((err: Error) => fail(err.message));
  process.once("SIGINT", () => end("Stopped.", 0));
  process.once("SIGTERM", () => end("Stopped.", 0));
  void backend.lost.then((why) => end(why, 1));
  await backend.showBanner(`Deorbital is controlling this laptop. Press ${STOP_KEY_NAME} to stop.`).catch((err: Error) => fail(err.message));
  const desktop = createDesktop(backend, { home });
  const steps = createSteps(desktop, home);
  const link = createLinkClient(home, pairing);

  /** How many stops the server sent. An action that arrived before the latest one is called off before it starts. */
  let stops = 0;

  async function handle(message: Extract<ServerMessage, { type: "action" }>, stopsWhenSent: number): Promise<void> {
    if (session.signal.aborted || stopsWhenSent !== stops) return say("Called off before it started.");
    const control = new AbortController();
    current = control;
    const raw = message.action as { type?: unknown } | null;
    let result: ActionResult | LocateResult | { pong: true };
    try {
      const resized = await desktop.resized();
      if (resized) {
        end(`The screen changed from ${backend.screen.width} × ${backend.screen.height} to ${resized.width} × ${resized.height}, so clicks would land in the wrong place. Run the client again.`, 1);
        result = { ok: false, error: "the laptop's screen changed size, so the client stopped" };
      } else if (raw?.type === "ping") result = { pong: true };
      else {
        const step = parseStep(raw);
        say(stepInWords(step));
        result = await steps.handle(step, control.signal);
      }
    } catch (err) {
      if (control.signal.aborted) return say("Called off.");
      if (!(err instanceof InvalidAction)) throw err;
      result = { ok: false, error: `not a valid action: ${err.message}` };
    } finally {
      if (current === control) current = undefined;
    }
    if ("ok" in result && !result.ok) say(`Could not do it: ${result.error}`);
    const refused = await link.answer(message.id, result, session.signal).catch((err: Error) => {
      if (err instanceof LinkClientError) return void end(`${err.message}. The client stopped.`, 1);
      return session.signal.aborted ? undefined : err.message;
    });
    if (refused) say(`The server did not take the result: ${refused}`);
  }

  const { screen, scale } = backend;
  const shown = `${screen.width} × ${screen.height}${scale === undefined ? "" : ` at ${Math.round(scale * 100)}%`}`;
  say(`Connecting to ${pairing.server} as "${pairing.name}". Screen ${shown}. Press ${STOP_KEY_NAME} to stop.`);
  void (async () => {
    try {
      for await (const message of link.open({ platform: backend.platform, screen, ...(scale === undefined ? {} : { scale }) }, session.signal)) {
        if (message.type === "stop") {
          stops += 1;
          current?.abort();
          say("Deorbital said stop: Stop everything, or the run ended or gave up waiting. Nothing is running now.");
        } else {
          // one after another, so a called-off action lets go of its keys before the next one starts
          const stopsWhenSent = stops;
          handling = handling.then(() => handle(message, stopsWhenSent)).catch((err: Error) => end(`The client failed: ${err.message}`, 1));
        }
      }
      end("The server closed the link, so the client stopped. Run it again to reconnect.", 1);
    } catch (err) {
      end(`${(err as Error).message}. The client stopped.`, 1);
    }
  })();

  const { message, code } = await outcome;
  await handling; // a stopped action lets go of the keys it held before the display closes
  backend.close();
  say(message);
  return code;
}

const [command, ...rest] = process.argv.slice(2);
if (command === "pair") await pair(rest);
else if (command === "run") process.exit(await run());
else fail(USAGE);
