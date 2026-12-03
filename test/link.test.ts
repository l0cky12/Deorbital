import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, test } from "node:test";
import { checkTool, getApproval } from "../src/approvals/approvals.ts";
import { createAuth } from "../src/auth/auth.ts";
import { createBots, type Bots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createDevices, type DeviceId, type Devices } from "../src/devices/devices.ts";
import { COMPUTER_TOOL, createLink, LinkError, type Link, type LinkErrorCode, type LinkSession } from "../src/devices/link.ts";
import { HELLO_HEADER, linkHeaders, parseHello, readFrame, SEQUENCE_HEADER, SIGNATURE_HEADER, signLink, TIMESTAMP_HEADER, type LinkFrame } from "../src/devices/link-signature.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSearch } from "../src/search/search.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault, type Vault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createAuthApi } from "../src/web/auth.ts";
import { createDevicesApi } from "../src/web/devices.ts";
import { createLinkApi } from "../src/web/link.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { createUsageApi } from "../src/web/usage.ts";

const PASSWORD = "correct horse battery";
const PING_TIMEOUT_MS = 150;

let tmp: string;
let db: ReturnType<typeof openDb>;
let server: Server;
let base: string;
let clock: Date;
let devices: Devices;
let link: Link;
let vault: Vault;
let bots: Bots;
let cookie: string;

/** Everything a process builds at startup, on the database file in `tmp`. Called again, it is a restart. */
async function start(): Promise<void> {
  db = openDb(join(tmp, "app.db"));
  const key = loadMasterKey(join(tmp, "vault.key"));
  const auth = createAuth(db, { required: true, now: () => clock });
  vault = createVault(db, key);
  bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const providers = createProviders(db, vault);
  const queue = createQueue(db);
  devices = createDevices(db, { key, now: () => clock });
  link = createLink(db, { devices, now: () => clock });
  server = createWebServer({
    owner: LOCAL_OWNER,
    auth: createAuthApi({ auth, owner: LOCAL_OWNER, setupCode: undefined }),
    bots,
    chat: createChat(db, bots, {
      run: () => {
        throw new Error("not used by these tests");
      },
    }),
    settings: createSettingsApi({ vault, bots, providers }),
    schedules: createSchedulesApi({ scheduler: createScheduler(db, queue, bots) }),
    approvals: createApprovalsApi({ db, bots, key: Buffer.alloc(32) }),
    search: createSearch(db),
    usage: createUsageApi({ db, bots }),
    memories: createMemoriesApi({ memories: createMemories(db), bots }),
    aboutMe: createAboutMe(db),
    devices: createDevicesApi({ devices, link, secrets: { names: () => [], set() {}, remove: () => false } }),
    link: createLinkApi({ db, devices, link, now: () => clock, pingTimeoutMs: PING_TIMEOUT_MS }),
    assets: loadAssets(),
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  if (!auth.hasPassword(LOCAL_OWNER)) await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const signedIn = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(signedIn.status, 200);
  cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
}

async function stop(): Promise<void> {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  db.close();
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-link-"));
  clock = new Date("2026-12-01T12:00:00Z");
  await start();
});
afterEach(async () => {
  await stop();
  rmSync(tmp, { recursive: true, force: true });
});

// ---- A tiny laptop client, built from the helpers the real client will use. ----

type Laptop = { id: DeviceId; secret: string; seq: number };
type Signed = Record<string, string>;

function pair(name = "Work laptop"): Laptop {
  const claimed = devices.claim({ code: devices.startPairing(LOCAL_OWNER).code, name, platform: "Linux" });
  assert.notEqual(claimed, "invalid");
  const { device, secret } = claimed as Exclude<typeof claimed, "invalid">;
  return { id: device.id, secret, seq: 0 };
}

const stamp = (): string => String(Math.floor(clock.getTime() / 1000));

/** The headers for the laptop's next request, with the next sequence number unless one is given. */
function sign(laptop: Laptop, body: string, seq: number = (laptop.seq += 1)): Signed {
  return linkHeaders(laptop.secret, laptop.id, seq, stamp(), body);
}

const HELLO = { platform: "Linux X11", screen: { width: 1920, height: 1080 } };
/** The hello every stream request carries. The laptop signs it as the request's body. */
const HELLO_TEXT = JSON.stringify(HELLO);
const getLink = (id: string, headers: Signed, signal?: AbortSignal, hello: string | null = HELLO_TEXT) =>
  fetch(`${base}/api/devices/${id}/link`, { headers: hello === null ? headers : { [HELLO_HEADER]: hello, ...headers }, signal });
const postLink = (id: string, body: string, headers: Signed) => fetch(`${base}/api/devices/${id}/link`, { method: "POST", headers, body });
const answer = (laptop: Laptop, body: unknown) => postLink(laptop.id, JSON.stringify(body), sign(laptop, JSON.stringify(body)));
const owner = (method: string, path: string, withCookie = true) => fetch(base + path, { method, headers: withCookie ? { Cookie: cookie } : {} });

async function refused(res: Response, status: number, message: RegExp): Promise<void> {
  const text = await res.text();
  assert.equal(res.status, status, text);
  assert.match((JSON.parse(text) as { error: string }).error, message);
}

type Stream = {
  /** The next frame, or undefined once the server has ended the stream. */
  next(): Promise<LinkFrame | undefined>;
  /** The next frame, checked and read the way the laptop would. */
  message(): Promise<{ seq: number; says: unknown }>;
  drop(): void;
};

async function openStream(laptop: Laptop): Promise<Stream> {
  const abort = new AbortController();
  const res = await getLink(laptop.id, sign(laptop, HELLO_TEXT), abort.signal);
  assert.equal(res.status, 200, "the stream opens");
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let lastSeq = 0;
  async function next(): Promise<LinkFrame | undefined> {
    for (;;) {
      const end = buffered.indexOf("\n\n");
      if (end < 0) {
        const { done, value } = await reader.read();
        if (done) return undefined;
        buffered += decoder.decode(value, { stream: true });
        continue;
      }
      const lines = buffered.slice(0, end).split("\n");
      buffered = buffered.slice(end + 2);
      const data = lines.find((l) => l.startsWith("data: "));
      if (!data) continue;
      const frame = JSON.parse(data.slice(6)) as LinkFrame;
      assert.ok(lines.includes(`id: ${frame.seq}`), "the event id is the frame's sequence number");
      return frame;
    }
  }
  return {
    next,
    async message() {
      const frame = await next();
      assert.ok(frame, "a frame arrived");
      const says = readFrame(laptop.secret, laptop.id, frame);
      assert.notEqual(says, undefined, "the server signed the frame for this laptop");
      assert.ok(frame.seq > lastSeq, "the frame's sequence number is above the last one");
      assert.equal(frame.timestamp, stamp());
      lastSeq = frame.seq;
      return { seq: frame.seq, says };
    },
    drop: () => abort.abort(),
  };
}

type ActionMessage = { type: "action"; id: string; action: unknown };

/** The action the laptop was just sent. */
async function sentAction(stream: Stream): Promise<ActionMessage> {
  const { says } = await stream.message();
  assert.equal((says as { type: string }).type, "action");
  return says as ActionMessage;
}

/** A session whose rejections wait to be asserted, since a test often looks at the stream before it looks at the action. */
function sessionOn(laptop: Laptop): LinkSession {
  const session = link.session(LOCAL_OWNER, laptop.id);
  return {
    ...session,
    act(action, opts) {
      const act = session.act(action, opts);
      act.catch(() => {});
      return act;
    },
  };
}

const rejectsWith = (act:Promise<unknown>, code: LinkErrorCode) => assert.rejects(act, (err) => err instanceof LinkError && err.code === code);

/** Still unsettled after the checks that came before it. */
async function stillWaiting(act: Promise<unknown>): Promise<void> {
  assert.equal(await Promise.race([act.then(() => "settled", () => "settled"), sleep(30).then(() => "waiting")]), "waiting");
}

// ---- The link ----

test("a valid message: the server sends an action over the stream, the laptop posts its result, and the caller gets it", async () => {
  const laptop = pair();
  assert.equal(link.connection(laptop.id), undefined);
  clock = new Date(clock.getTime() + 60_000);
  const stream = await openStream(laptop);
  assert.deepEqual(link.connection(laptop.id), HELLO);
  assert.equal(devices.list(LOCAL_OWNER)[0]!.lastSeenAt, clock.toISOString(), "a verified request marks the laptop as seen");

  const act = sessionOn(laptop).act({ type: "click", x: 10, y: 20 });
  const { seq, says } = await stream.message();
  const sent = says as ActionMessage;
  assert.equal(seq, 1);
  assert.match(sent.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(sent, { type: "action", id: sent.id, action: { type: "click", x: 10, y: 20 } });

  const res = await answer(laptop, { id: sent.id, result: { clicked: true } });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await act, { clicked: true });
});

test("one action at a time: the second is sent only after the first is answered", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  const session = sessionOn(laptop);
  const first = session.act("first");
  const second = session.act("second");
  const one = await sentAction(stream);
  assert.equal(one.action, "first");

  const upcoming = stream.message();
  assert.equal(await Promise.race([upcoming.then(() => "sent"), sleep(50).then(() => "nothing")]), "nothing", "the second action waits");
  assert.equal((await answer(laptop, { id: one.id, result: 1 })).status, 200);
  assert.equal(await first, 1);

  const two = (await upcoming).says as ActionMessage;
  assert.equal(two.action, "second");
  assert.equal((await answer(laptop, { id: two.id, error: "the window is gone" })).status, 200);
  await assert.rejects(second, (err) => err instanceof LinkError && err.code === "failed" && err.message === "the window is gone");
});

test("a replay: the same signed request sent twice is refused the second time", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  const session = sessionOn(laptop);
  const act = session.act("first");
  const { id } = await sentAction(stream);
  const body = JSON.stringify({ id, result: "done" });
  const headers = sign(laptop, body);

  assert.equal((await postLink(laptop.id, body, headers)).status, 200);
  assert.equal(await act, "done");
  await refused(await postLink(laptop.id, body, headers), 409, /sequence number 2 is not above 2/);

  const open = sign(laptop, HELLO_TEXT);
  const reopened = await getLink(laptop.id, open);
  assert.equal(reopened.status, 200);
  await reopened.body!.cancel();
  await refused(await getLink(laptop.id, open), 409, /not above 3/);
});

test("tampering: a body, sequence number or timestamp changed after signing is refused", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  const act = sessionOn(laptop).act("first");
  const { id } = await sentAction(stream);
  const body = JSON.stringify({ id, result: "honest" });
  const headers = sign(laptop, body);

  await refused(await postLink(laptop.id, JSON.stringify({ id, result: "forged" }), headers), 401, /bad signature/);
  await refused(await postLink(laptop.id, body, { ...headers, [SEQUENCE_HEADER]: "99" }), 401, /bad signature/);
  await refused(await postLink(laptop.id, body, { ...headers, [TIMESTAMP_HEADER]: String(Number(stamp()) + 1) }), 401, /bad signature/);
  await refused(await postLink(laptop.id, body, { ...headers, [SIGNATURE_HEADER]: "sha256=" + "0".repeat(64) }), 401, /bad signature/);
  const { [SEQUENCE_HEADER]: _, ...unnumbered } = headers;
  await refused(await postLink(laptop.id, body, unnumbered), 401, /unsigned request/);
  await stillWaiting(act);

  assert.equal((await postLink(laptop.id, body, headers)).status, 200, "the untouched request still passes, so nothing above used its number");
  assert.equal(await act, "honest");
});

test("an old sequence number is refused, a gap is not, and the refusal names the last number accepted", async () => {
  const laptop = pair();
  laptop.seq = 9;
  const stream = await openStream(laptop);
  const act = sessionOn(laptop).act("first");
  const { id } = await sentAction(stream);
  const body = JSON.stringify({ id, result: "done" });

  await refused(await postLink(laptop.id, body, sign(laptop, body, 9)), 409, /sequence number 9 is not above 10, the last one accepted/);
  await refused(await postLink(laptop.id, body, sign(laptop, body, 10)), 409, /not above 10/);
  await refused(await postLink(laptop.id, body, sign(laptop, body, 0)), 401, /sequence number/);
  await stillWaiting(act);
  assert.equal((await postLink(laptop.id, body, sign(laptop, body, 500))).status, 200);
  assert.equal(await act, "done");
});

test("a revoked key: the laptop's actions end, its stream gets a signed stop and closes, and its next request is refused", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  const session = sessionOn(laptop);
  const inFlight = session.act("first");
  const queued = session.act("second");
  const { id } = await sentAction(stream);

  devices.revoke(LOCAL_OWNER, laptop.id);
  await rejectsWith(inFlight, "revoked");
  await rejectsWith(queued, "revoked");
  assert.deepEqual((await stream.message()).says, { type: "stop" });
  assert.equal(await stream.next(), undefined, "the server closed the stream");
  assert.equal(link.connection(laptop.id), undefined);

  await refused(await answer(laptop, { id, result: "late" }), 401, /this laptop is not paired/);
  await refused(await getLink(laptop.id, sign(laptop, HELLO_TEXT)), 401, /this laptop is not paired/);
  await rejectsWith(session.act("third"), "stopped");
  assert.throws(() => sessionOn(laptop), LinkError);
});

test("a message for another laptop: one laptop's signed request, key or result does nothing on another's address", async () => {
  const [a, b] = [pair("A"), pair("B")];
  const [streamA, streamB] = [await openStream(a), await openStream(b)];
  const actA = sessionOn(a).act("for A");
  const actB = sessionOn(b).act("for B");
  const sentA = await sentAction(streamA);
  const sentB = await sentAction(streamB);
  const body = JSON.stringify({ id: sentB.id, result: "from A" });

  await refused(await postLink(b.id, body, sign(a, body)), 401, /bad signature/);
  await refused(await postLink(b.id, body, linkHeaders(a.secret, b.id, 50, stamp(), body)), 401, /bad signature/);
  await refused(await answer(a, { id: sentB.id, result: "from A" }), 409, /not waiting for this action/);
  const envelope = { direction: "to-server", seq: 50, timestamp: stamp() } as const;
  assert.notEqual(signLink(a.secret, { ...envelope, deviceId: a.id }, body), signLink(a.secret, { ...envelope, deviceId: b.id }, body), "the laptop's id is signed, apart from its key");
  await stillWaiting(actA);
  await stillWaiting(actB);

  assert.equal((await answer(b, { id: sentB.id, result: "from B" })).status, 200);
  assert.equal(await actB, "from B");
  assert.equal((await answer(a, { id: sentA.id, result: "from A" })).status, 200);
  assert.equal(await actA, "from A");
  await refused(await answer(a, { id: sentA.id, result: "again" }), 409, /not waiting for this action/);
});

test("a reflected message: a frame the server signed is refused when sent back as a laptop's request", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  link.stopAll(LOCAL_OWNER);
  link.stopAll(LOCAL_OWNER);
  const waiting = sessionOn(laptop).act("first");
  await stream.next();
  await stream.next();
  const frame = await stream.next();
  assert.ok(frame);
  assert.equal((JSON.parse(frame.body) as ActionMessage).action, "first");
  assert.ok(frame.seq > laptop.seq, "the frame's number is one the laptop has not used, so only the signature can refuse it");
  const reflected = { [TIMESTAMP_HEADER]: frame.timestamp, [SEQUENCE_HEADER]: String(frame.seq), [SIGNATURE_HEADER]: frame.signature };

  await refused(await postLink(laptop.id, frame.body, reflected), 401, /bad signature/);
  assert.equal(frame.signature, signLink(laptop.secret, { direction: "to-laptop", deviceId: laptop.id, seq: frame.seq, timestamp: frame.timestamp }, frame.body));
  await stillWaiting(waiting);
});

test("a held-back message: one delivered after a later one, or more than 5 minutes late, is refused", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  const session = sessionOn(laptop);
  const act = session.act("first");
  const { id } = await sentAction(stream);
  const held = JSON.stringify({ id, result: "held back" });
  const heldHeaders = sign(laptop, held);
  const later = JSON.stringify({ id, result: "sent after it" });

  assert.equal((await postLink(laptop.id, later, sign(laptop, later))).status, 200);
  assert.equal(await act, "sent after it");
  await refused(await postLink(laptop.id, held, heldHeaders), 409, /sequence number 2 is not above 3/);

  const slow = session.act("second");
  const second = await sentAction(stream);
  const late = JSON.stringify({ id: second.id, result: "too late" });
  const lateHeaders = sign(laptop, late);
  clock = new Date(clock.getTime() + 5 * 60_000 + 1000);
  await refused(await postLink(laptop.id, late, lateHeaders), 401, /stale or malformed timestamp/);
  await stillWaiting(slow);
  assert.equal((await answer(laptop, { id: second.id, result: "on time" })).status, 200, "the stale one did not use up its number");
  assert.equal(await slow, "on time");
});

test("a replay after a restart is still refused, and the server's own numbers keep rising", async () => {
  const laptop = pair();
  const openHeaders = sign(laptop, HELLO_TEXT);
  const first = await getLink(laptop.id, openHeaders);
  assert.equal(first.status, 200);
  const act = sessionOn(laptop).act("before");
  const frame = JSON.parse((await first.body!.getReader().read().then((r) => new TextDecoder().decode(r.value))).split("data: ")[1]!) as LinkFrame;
  assert.equal(frame.seq, 1);
  const body = JSON.stringify({ id: (JSON.parse(frame.body) as ActionMessage).id, result: "done" });
  const resultHeaders = sign(laptop, body);
  assert.equal((await postLink(laptop.id, body, resultHeaders)).status, 200);
  assert.equal(await act, "done");

  await stop();
  await start();

  await refused(await getLink(laptop.id, openHeaders), 409, /sequence number 1 is not above 2/);
  await refused(await postLink(laptop.id, body, resultHeaders), 409, /sequence number 2 is not above 2/);
  const stream = await openStream(laptop);
  const again = sessionOn(laptop).act("after");
  const { seq, says } = await stream.message();
  assert.equal(seq, 2, "above the last number sent before the restart");
  assert.equal((await answer(laptop, { id: (says as ActionMessage).id, result: "still works" })).status, 200);
  assert.equal(await again, "still works");
});

test("the kill switch stops a running action, the waiting ones and the run, denies computer approvals, and tells the laptop", async () => {
  const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const bot = bots.create(LOCAL_OWNER, { name: "Helper", instructions: "", selection: { providerId: provider.id, model: "m" }, tools: [] });
  const ask = (tool: string) => {
    const verdict = checkTool(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool, summary: `use ${tool}`, requireApproval: true, now: clock });
    assert.equal(verdict.outcome, "pending");
    return (verdict as { approvalId: number }).approvalId;
  };
  const [computer, other] = [ask(COMPUTER_TOOL), ask("web_fetch")];
  const laptop = pair();
  const idle = pair("Idle laptop");
  const stream = await openStream(laptop);
  const idleStream = await openStream(idle);
  const session = sessionOn(laptop);
  const running = session.act("running");
  const queued = session.act("queued");
  const sent = await sentAction(stream);
  assert.equal(sent.action, "running");

  const res = await owner("POST", "/api/devices/stop");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { stoppedActions: 2, deniedApprovals: 1, laptopsTold: 2 });
  await rejectsWith(running, "stopped");
  await rejectsWith(queued, "stopped");
  assert.deepEqual((await stream.message()).says, { type: "stop" });
  assert.deepEqual((await idleStream.message()).says, { type: "stop" });
  assert.equal(getApproval(db, { ownerId: LOCAL_OWNER, id: computer, now: clock })!.status, "denied");
  assert.equal(getApproval(db, { ownerId: LOCAL_OWNER, id: other, now: clock })!.status, "pending");
  await rejectsWith(session.act("more"), "stopped");
  await refused(await answer(laptop, { id: sent.id, result: "late" }), 409, /not waiting for this action/);

  const logged = db.prepare("SELECT detail FROM activity_log WHERE owner_id = ? AND action = 'link_stopped'").all(LOCAL_OWNER) as { detail: string }[];
  assert.equal(logged.length, 1);
  assert.deepEqual(JSON.parse(logged[0]!.detail), { stoppedActions: 2, deniedApprovals: 1, laptopsTold: 2, summary: "Stopped everything on the paired laptops." });

  const listed = (await (await owner("GET", "/api/devices")).json()) as { devices: { id: string; connection: unknown }[] };
  assert.deepEqual(listed.devices.map((d) => d.connection), [HELLO, HELLO], "the streams stay open");
  const next = sessionOn(laptop).act("a new run");
  const fresh = await sentAction(stream);
  assert.equal((await answer(laptop, { id: fresh.id, result: "works" })).status, 200);
  assert.equal(await next, "works");
});

test("the kill switch and the ping need a session, and the laptop's routes do not", async () => {
  const laptop = pair();
  for (const path of ["/api/devices/stop", `/api/devices/${laptop.id}/ping`]) {
    await refused(await owner("POST", path, false), 401, /sign in required/);
  }
  await refused(await getLink(laptop.id, {}), 401, /unsigned request/);
  await refused(await postLink(laptop.id, "{}", {}), 401, /unsigned request/);
  await refused(await getLink("00000000-0000-4000-8000-000000000000", sign(laptop, HELLO_TEXT)), 401, /this laptop is not paired/);
});

test("the stream needs a signed hello with the platform and screen size, and a bad one does not use up the number", async () => {
  const laptop = pair();
  await refused(await getLink(laptop.id, sign(laptop, ""), undefined, null), 400, /platform and screen size/);
  for (const bad of ["not json", "{}", JSON.stringify({ ...HELLO, extra: 1 }), JSON.stringify({ ...HELLO, platform: " " }), JSON.stringify({ ...HELLO, screen: { width: 0, height: 800 } })]) {
    await refused(await getLink(laptop.id, sign(laptop, bad), undefined, bad), 400, /hello|platform|screen/);
  }
  const forged = JSON.stringify({ ...HELLO, screen: { width: 640, height: 480 } });
  await refused(await getLink(laptop.id, sign(laptop, HELLO_TEXT), undefined, forged), 401, /bad signature/);

  const res = await getLink(laptop.id, sign(laptop, HELLO_TEXT, 1));
  assert.equal(res.status, 200, "none of the refusals above took sequence number 1");
  assert.deepEqual(link.connection(laptop.id), HELLO);
  await res.body!.cancel();
});

test("the hello may carry the display scale, from 0.5 to 8 and nothing else, and the server keeps it", async () => {
  assert.deepEqual(parseHello(JSON.stringify({ ...HELLO, scale: 1.5 })), { ...HELLO, scale: 1.5 });
  assert.deepEqual(parseHello(JSON.stringify({ ...HELLO, scale: 0.5 })), { ...HELLO, scale: 0.5 });
  assert.deepEqual(parseHello(JSON.stringify({ ...HELLO, scale: 8 })), { ...HELLO, scale: 8 });
  assert.deepEqual(parseHello(HELLO_TEXT), HELLO, "a laptop with no scale sends none, and none comes back");
  for (const scale of [0.49, 8.01, 0, -1, "1.5", null, true, [1.5], { v: 1.5 }]) {
    assert.match((parseHello(JSON.stringify({ ...HELLO, scale })) as { invalid: string }).invalid, /scale|platform|screen/, `scale ${JSON.stringify(scale)} is refused`);
  }
  assert.ok("invalid" in parseHello('{"platform":"Windows","screen":{"width":1920,"height":1200},"scale":NaN}'), "NaN is not JSON");
  assert.ok("invalid" in parseHello(JSON.stringify({ ...HELLO, scale: 1.5, extra: 1 })), "nothing else comes with the scale");

  const laptop = pair();
  const windows = { platform: "Windows", screen: { width: 1920, height: 1200 }, scale: 1.25 };
  const text = JSON.stringify(windows);
  const res = await getLink(laptop.id, sign(laptop, text, 1), undefined, text);
  assert.equal(res.status, 200);
  assert.deepEqual(link.connection(laptop.id), windows);
  await res.body!.cancel();
});

test("the whole loop over HTTP: pair with a code, open the stream, and answer the owner's ping", async () => {
  const { code } = (await (await owner("POST", "/api/devices/pairing-code")).json()) as { code: string };
  const claimed = await fetch(base + "/api/devices/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, name: "Work laptop", platform: "Linux" }) });
  assert.equal(claimed.status, 201);
  const { device, secret } = (await claimed.json()) as { device: { id: DeviceId }; secret: string };
  const laptop: Laptop = { id: device.id, secret, seq: 0 };
  const connection = async () => ((await (await owner("GET", "/api/devices")).json()) as { devices: { connection: unknown }[] }).devices[0]!.connection;

  assert.equal(await connection(), null);
  await refused(await owner("POST", `/api/devices/${laptop.id}/ping`), 409, /this laptop is not connected/);
  const stream = await openStream(laptop);
  assert.deepEqual(await connection(), HELLO, "the owner sees the platform and screen size the laptop said when it connected");

  const ping = owner("POST", `/api/devices/${laptop.id}/ping`);
  const sent = await sentAction(stream);
  assert.deepEqual(sent.action, { type: "ping" });
  assert.equal((await answer(laptop, { id: sent.id, result: { pong: true } })).status, 200);
  const res = await ping;
  assert.equal(res.status, 200);
  const { result, ms } = (await res.json()) as { result: unknown; ms: number };
  assert.deepEqual(result, { pong: true });
  assert.ok(Number.isInteger(ms) && ms >= 0);
});

test("a ping the laptop does not answer times out, tells the laptop to stop, and frees it for the next action", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  const ping = owner("POST", `/api/devices/${laptop.id}/ping`);
  const sent = await sentAction(stream);
  await refused(await ping, 504, /did not answer/);
  assert.deepEqual((await stream.message()).says, { type: "stop" });
  await refused(await answer(laptop, { id: sent.id, result: "late" }), 409, /not waiting for this action/);

  const failing = owner("POST", `/api/devices/${laptop.id}/ping`);
  const again = await sentAction(stream);
  assert.equal((await answer(laptop, { id: again.id, error: "no screen" })).status, 200);
  await refused(await failing, 409, /the laptop answered with an error: no screen/);
  await refused(await owner("POST", "/api/devices/00000000-0000-4000-8000-000000000000/ping"), 404, /no such laptop/);
});

test("a dropped stream ends the laptop's actions as offline, and a new stream replaces the old one", async () => {
  const laptop = pair();
  const session = sessionOn(laptop);
  await rejectsWith(session.act("nobody is listening"), "offline");

  const first = await openStream(laptop);
  const lost = session.act("first");
  await sentAction(first);
  const second = await openStream(laptop);
  await rejectsWith(lost, "offline");
  assert.equal(await first.next(), undefined, "the server closed the stream it replaced");
  assert.deepEqual(link.connection(laptop.id), HELLO);

  const dropped = session.act("second");
  await sentAction(second);
  second.drop();
  await rejectsWith(dropped, "offline");
  assert.equal(link.connection(laptop.id), undefined);
});

test("a caller's signal calls an action off: the laptop is told to stop, and the next action goes out", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  const session = sessionOn(laptop);
  const abort = new AbortController();
  const called = session.act("first", { signal: abort.signal });
  const waitingBehind = session.act("second");
  await sentAction(stream);

  abort.abort();
  await rejectsWith(called, "aborted");
  assert.deepEqual((await stream.message()).says, { type: "stop" });
  const next = await sentAction(stream);
  assert.equal(next.action, "second");
  assert.equal((await answer(laptop, { id: next.id, result: "done" })).status, 200);
  assert.equal(await waitingBehind, "done");
  await rejectsWith(session.act("third", { signal: abort.signal }), "aborted");
});

test("ending a session stops its own actions and no other session's", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  const [ended, other] = [sessionOn(laptop), sessionOn(laptop)];
  const running = ended.act("first");
  const kept = other.act("second");
  const queued = ended.act("third");
  await sentAction(stream);

  ended.end();
  await rejectsWith(running, "stopped");
  await rejectsWith(queued, "stopped");
  await rejectsWith(ended.act("fourth"), "stopped");
  assert.deepEqual((await stream.message()).says, { type: "stop" });
  const next = await sentAction(stream);
  assert.equal(next.action, "second");
  assert.equal((await answer(laptop, { id: next.id, result: "done" })).status, 200);
  assert.equal(await kept, "done");
});

test("an action whose session became blocked while it waited is refused as it leaves the queue, and the next one goes out", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  let block = false;
  const running = sessionOn(laptop);
  const blockable = link.session(LOCAL_OWNER, laptop.id, { blocked: () => block });
  const first = running.act("first");
  const refused = rejectsWith(blockable.act("second"), "blocked");
  const kept = running.act("third");
  const one = await sentAction(stream);

  block = true;
  assert.equal((await answer(laptop, { id: one.id, result: "done" })).status, 200);
  assert.equal(await first, "done");
  await refused;
  const next = await sentAction(stream);
  assert.equal(next.action, "third", "the blocked action was never sent");
  assert.equal((await answer(laptop, { id: next.id, result: "done" })).status, 200);
  assert.equal(await kept, "done");
});

test("an action that cannot be sent as JSON is refused at once and does not hold up the laptop", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  const session = sessionOn(laptop);
  await assert.rejects(session.act({ big: 1n }), TypeError);
  const kept = session.act("next");
  const next = await sentAction(stream);
  assert.equal(next.action, "next");
  assert.equal((await answer(laptop, { id: next.id, result: "done" })).status, 200);
  assert.equal(await kept, "done");
});

test("a result that is not valid JSON or not a result is refused, and an empty body can never be one", async () => {
  const laptop = pair();
  const stream = await openStream(laptop);
  const act = sessionOn(laptop).act("first");
  const { id } = await sentAction(stream);
  for (const body of ["", "not json", "[]", JSON.stringify({ id }), JSON.stringify({ id, error: 5 }), JSON.stringify({ id, result: 1, error: "both" })]) {
    const res = await postLink(laptop.id, body, sign(laptop, body));
    assert.equal(res.status, 400, body);
    await res.body?.cancel();
  }
  await stillWaiting(act);
  const screenshot = "x".repeat(5 * 1024 * 1024);
  assert.equal((await answer(laptop, { id, result: screenshot })).status, 200, "a result may be as large as a screenshot");
  assert.equal(await act, screenshot);
});
