import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { readPairing, writePairing, type Pairing } from "../client/config.ts";
import { createLinkClient, LinkClientError, type ServerMessage } from "../client/link.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import type { DeviceId } from "../src/devices/devices.ts";
import { signedFrame, type LinkFrame } from "../src/devices/link-signature.ts";
import { startLinkServer, type LinkServer } from "./link-server.ts";

// The laptop client's half of the link, against the server's real routes: what the client signs, the server takes,
// and what the server signs, the client takes.

const HELLO = { platform: "Linux X11", screen: { width: 1920, height: 1080 } };

let server: LinkServer;
let home: string;

beforeEach(async () => {
  server = await startLinkServer();
  home = mkdtempSync(join(tmpdir(), "deorbital-client-home-"));
});
afterEach(async () => {
  await server.stop();
  rmSync(home, { recursive: true, force: true });
});

/** Pairs over HTTP, the way `client/main.ts pair` does, and saves the pairing. */
async function pairOverHttp(): Promise<Pairing> {
  const res = await fetch(server.base + "/api/devices/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: await server.pairingCode(), name: "Test laptop", platform: "Linux X11" }),
  });
  assert.equal(res.status, 201);
  const { device, secret } = (await res.json()) as { device: { id: string; name: string }; secret: string };
  const pairing = { server: server.base, deviceId: device.id, name: device.name, secret, sentSeq: 0, takenSeq: 0 };
  writePairing(home, pairing);
  return pairing;
}

async function nextMessage(stream: AsyncGenerator<ServerMessage>): Promise<ServerMessage> {
  const { value, done } = await stream.next();
  assert.ok(!done, "the stream is still open");
  return value;
}

test("a client-signed stream and result pass the server's checks, and the client takes the server's signed messages", async () => {
  const pairing = await pairOverHttp();
  const stop = new AbortController();
  const stream = createLinkClient(home, pairing).open(HELLO, stop.signal);
  const first = stream.next(); // the request goes out on the first pull
  const session = await waitFor(() => server.link.connection(pairing.deviceId as DeviceId) && server.link.session(LOCAL_OWNER, pairing.deviceId as DeviceId));
  assert.deepEqual(server.link.connection(pairing.deviceId as DeviceId), HELLO, "the server verified the client's signed hello");

  const acted = session.act({ type: "screenshot" });
  const { value: sent } = await first;
  assert.ok(sent?.type === "action");
  assert.deepEqual(sent.action, { type: "screenshot" });
  const result = { ok: false, error: "no screen in this test" };
  assert.equal(await createLinkClient(home, readPairing(home)!).answer(sent.id, result, new AbortController().signal), undefined, "the server took the client-signed result");
  assert.deepEqual(await acted, result);

  server.link.stopAll(LOCAL_OWNER);
  assert.deepEqual(await nextMessage(stream), { type: "stop" });
  stop.abort();
  assert.deepEqual(await stream.next(), { value: undefined, done: true }, "aborting ends the stream quietly");
  assert.equal(statSync(join(home, "device.json")).mode & 0o777, 0o600, "the key is readable by its user only");
});

test("sequence numbers are saved, so a restarted client is not refused as a replay", async () => {
  const pairing = await pairOverHttp();
  for (let run = 1; run <= 3; run++) {
    const stop = new AbortController();
    const stream = createLinkClient(home, readPairing(home)!).open(HELLO, stop.signal);
    const pulled = stream.next();
    await waitFor(() => server.link.connection(pairing.deviceId as DeviceId));
    server.link.stopAll(LOCAL_OWNER);
    assert.deepEqual((await pulled).value, { type: "stop" }, `run ${run} connected`);
    stop.abort();
    await stream.next();
    await waitFor(() => server.link.connection(pairing.deviceId as DeviceId) === undefined);
  }
  const saved = readPairing(home)!;
  assert.equal(saved.sentSeq, 3);
  assert.ok(saved.takenSeq >= 3);
});

test("the client refuses a message the server did not sign for it, and one that repeats a number", async () => {
  const pairing = { server: "", deviceId: "dev-1", name: "x", secret: "laptop-key", sentSeq: 0, takenSeq: 0 };
  const now = () => String(Math.floor(Date.now() / 1000));
  const cases: { frames: LinkFrame[]; error: RegExp }[] = [
    { frames: [signedFrame("another-key", "dev-1", 1, now(), '{"type":"stop"}')], error: /not signed by the server for this laptop/ },
    { frames: [signedFrame("laptop-key", "dev-2", 1, now(), '{"type":"stop"}')], error: /not signed by the server for this laptop/ },
    { frames: [signedFrame("laptop-key", "dev-1", 5, now(), '{"type":"stop"}'), signedFrame("laptop-key", "dev-1", 5, now(), '{"type":"stop"}')], error: /numbered 5, not above 5/ },
    { frames: [signedFrame("laptop-key", "dev-1", 1, String(Number(now()) - 600), '{"type":"stop"}')], error: /more than 5 minutes old/ },
  ];
  for (const { frames, error } of cases) {
    const fake: Server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const f of frames) res.write(`id: ${f.seq}\ndata: ${JSON.stringify(f)}\n\n`);
      res.end();
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    const p = { ...pairing, server: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` };
    writePairing(home, p);
    const taken: ServerMessage[] = [];
    await assert.rejects(
      (async () => {
        for await (const m of createLinkClient(home, p).open(HELLO, new AbortController().signal)) taken.push(m);
      })(),
      (err: Error) => err instanceof LinkClientError && error.test(err.message),
    );
    assert.equal(taken.length, frames.length - 1, "only the frames before the bad one were taken");
    await new Promise((r) => fake.close(r));
  }
});

test("a client whose laptop was paired again stops, and leaves the new pairing alone", async () => {
  const old = await pairOverHttp();
  const stream = createLinkClient(home, old).open(HELLO, new AbortController().signal);
  const pulled = stream.next();
  await waitFor(() => server.link.connection(old.deviceId as DeviceId));
  const replaced = await pairOverHttp();
  server.link.stopAll(LOCAL_OWNER);
  await assert.rejects(pulled, /paired again while the client ran/);
  assert.equal(readPairing(home)!.deviceId, replaced.deviceId, "the new key is still saved");
  assert.equal(readPairing(home)!.secret, replaced.secret);
});

test("the server's refusal reaches the owner as text", async () => {
  const pairing = await pairOverHttp();
  assert.equal(server.devices.revoke(LOCAL_OWNER, pairing.deviceId as DeviceId)?.status, "revoked");
  await assert.rejects(createLinkClient(home, pairing).open(HELLO, new AbortController().signal).next(), /the server refused the link \(401\): this laptop is not paired/);
});

async function waitFor<T>(check: () => T | undefined | false): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out waiting");
}
