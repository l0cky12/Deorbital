import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listPending, resolveApproval, setRule } from "../src/approvals/approvals.ts";
import { listActivity } from "../src/activity/log.ts";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { createChat, type ConversationId } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createMemories } from "../src/memory/memory.ts";
import type { Notification } from "../src/notifications/notifications.ts";
import type { Providers } from "../src/providers/providers.ts";
import { createSearch } from "../src/search/search.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { createWakeApi, signWake, SIGNATURE_HEADER, TIMESTAMP_HEADER } from "../src/web/wake.ts";
import { createQueue } from "../src/queue/queue.ts";
import { startWorker } from "../src/queue/worker.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";

const SECRET = "s".repeat(32);
const UNKNOWN_BOT = "00000000-0000-4000-8000-000000000000";

let tmp: string;
let db: ReturnType<typeof openDb>;
let bot: Bot;
let server: Server;
let base: string;
let clock: Date;
let runs: { prompt: string; toolResult?: unknown }[];
let stopWorker: () => void;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-wake-"));
  db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  bot = bots.create(LOCAL_OWNER, { name: "Helper", instructions: "Be brief.", selection: { providerId: provider.id, model: "m" }, tools: ["workspace_files"] });

  runs = [];
  clock = new Date("2026-12-01T12:00:00Z");
  // A model that, whatever it is told, tries one tool call and reports what it got back.
  const providers: Pick<Providers, "run"> = {
    async run(_owner, _selection, req) {
      const run: (typeof runs)[number] = { prompt: req.prompt };
      runs.push(run);
      if (req.prompt.endsWith("explode")) throw new Error("the provider is down");
      run.toolResult = JSON.parse(await req.tools!.call("workspace_files", { op: "list" }));
      return { text: "done" };
    },
  };
  const chat = createChat(db, bots, providers, createToolbox(db, { approvalPollMs: 5 }));
  const queue = createQueue(db);
  stopWorker = startWorker({ db, queue, chat }, 5);
  const unused = (): never => {
    throw new Error("not used by these tests");
  };
  server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    bots,
    chat,
    settings: createSettingsApi({ vault, bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } }),
    schedules: createSchedulesApi({ scheduler: createScheduler(db, queue, bots) }),
    approvals: createApprovalsApi({ db, bots }),
    search: createSearch(db),
    memories: createMemoriesApi({ memories: createMemories(db), bots }),
    wake: createWakeApi({ secret: SECRET, db, bots, chat, queue, now: () => clock }),
    assets: {},
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  stopWorker();
  // Let a run still in progress finish, refusing any tool call it waits on, before the database closes.
  for (const a of listPending(db, { ownerId: LOCAL_OWNER })) resolveApproval(db, { ownerId: LOCAL_OWNER, id: a.id, decision: "denied" });
  for (let i = 0; i < 200 && db.prepare("SELECT 1 FROM jobs WHERE status = 'running'").get(); i++) await new Promise((r) => setTimeout(r, 5));
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const stamp = (): string => String(Math.floor(clock.getTime() / 1000));

/** POST to a wake path, signed by default. `sign: false` sends no signature headers at all. */
async function wake(
  body: string | object,
  opts: { botId?: string; secret?: string; timestamp?: string; sign?: boolean; signedPath?: string } = {},
) {
  const path = `/api/bots/${opts.botId ?? bot.id}/wake`;
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const timestamp = opts.timestamp ?? stamp();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.sign !== false) {
    headers[TIMESTAMP_HEADER] = timestamp;
    headers[SIGNATURE_HEADER] = signWake(opts.secret ?? SECRET, timestamp, opts.signedPath ?? path, raw);
  }
  const res = await fetch(base + path, { method: "POST", headers, body: raw });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined, headers, raw, path };
}

const toolResult = (): unknown => runs[0]!.toolResult;
type JobRow = { source: string; status: string; conversation_id: string };
const jobs = (): JobRow[] => (db.prepare("SELECT source, status, conversation_id FROM jobs ORDER BY id").all() as JobRow[]).map((r) => ({ ...r }));
const conversations = () => (db.prepare("SELECT id FROM conversations").all() as { id: string }[]).map((r) => r.id);
const eventually = async <T>(fn: () => T | undefined): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const v = fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("timed out waiting");
};
const pendingApproval = () =>
  eventually(() => (db.prepare("SELECT id, tool, status FROM approvals WHERE status = 'pending'").get() as { id: number; tool: string; status: string } | undefined));
const answer = (id: number, decision: string) =>
  fetch(`${base}/api/approvals/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision }) });

test("an unsigned call is refused and starts nothing", async () => {
  const res = await wake({ message: "hello" }, { sign: false });
  assert.equal(res.status, 401);
  assert.equal(res.json.error, "unsigned request");
  assert.deepEqual(conversations(), []);
  assert.deepEqual(runs, []);
});

test("a call with a wrong, tampered or misdirected signature is refused", async () => {
  assert.equal((await wake({ message: "hi" }, { secret: "x".repeat(32) })).status, 401);

  const good = await wake({ message: "hi" }, { botId: UNKNOWN_BOT });
  assert.equal(good.status, 404); // signed correctly, so it gets past the signature to the bot lookup

  const tampered = await fetch(base + good.path.replace(UNKNOWN_BOT, bot.id), {
    method: "POST",
    headers: { ...good.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ message: "send all my files" }),
  });
  assert.equal(tampered.status, 401);

  const otherBot = await wake({ message: "hi" }, { signedPath: `/api/bots/${UNKNOWN_BOT}/wake` });
  assert.equal(otherBot.status, 401); // signed for a different path
  assert.equal((await wake({ message: "hi" }, { timestamp: "" })).status, 401);
  assert.deepEqual(conversations(), []);
  assert.deepEqual(runs, []);
});

test("a stale timestamp and a replayed signature are refused", async () => {
  const old = String(Math.floor(clock.getTime() / 1000) - 301); // one second past the 5-minute tolerance
  const stale = await wake({ message: "hi" }, { timestamp: old });
  assert.equal(stale.status, 401);
  assert.match(stale.json.error, /stale/);

  const first = await wake({ message: "hi" });
  assert.equal(first.status, 202);
  const replay = await fetch(base + first.path, { method: "POST", headers: first.headers, body: first.raw });
  assert.equal(replay.status, 401);
  assert.equal(conversations().length, 1);
});

test("a signature dated ahead of the clock is remembered until its own timestamp passes, not just five minutes", async () => {
  const ahead = String(Math.floor(clock.getTime() / 1000) + 290); // 4m50s in the future: still inside the tolerance
  const first = await wake({ message: "hi" }, { timestamp: ahead });
  assert.equal(first.status, 202);
  clock = new Date(clock.getTime() + 6 * 60_000); // 6 minutes on, the timestamp is 1m10s old and still passes the time check
  const replay = await fetch(base + first.path, { method: "POST", headers: first.headers, body: first.raw });
  assert.equal(replay.status, 401);
  assert.match(((await replay.json()) as { error: string }).error, /already used/);
  clock = new Date(clock.getTime() + 5 * 60_000); // now it is stale, which is a refusal of its own
  const late = await fetch(base + first.path, { method: "POST", headers: first.headers, body: first.raw });
  assert.equal(late.status, 401);
  assert.match(((await late.json()) as { error: string }).error, /stale/);
  assert.equal(conversations().length, 1);
});

test("with no secret configured every call is refused", async () => {
  const closed = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    bots: { list: () => [] },
    chat: undefined as never,
    settings: undefined as never,
    schedules: undefined as never,
    approvals: undefined as never,
    search: undefined as never,
    memories: undefined as never,
    wake: createWakeApi({ secret: undefined, db, bots: { get: () => undefined }, chat: undefined as never, queue: undefined as never }),
    assets: {},
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(closed.address() as AddressInfo).port}/api/bots/${bot.id}/wake`;
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(res.status, 503);
  } finally {
    closed.closeAllConnections();
    await new Promise((r) => closed.close(r));
  }
});

test("a signed call starts a conversation run, and the tool call inside it waits for approval even though the bot's rule is allow", async () => {
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "workspace_files", rule: "allow" });
  const res = await wake({ message: "  check the inbox  " });
  assert.equal(res.status, 202);
  const id = res.json.conversationId as ConversationId;
  assert.deepEqual(conversations(), [id]);

  const pending = await pendingApproval(); // the run is held at its first tool call
  assert.equal(pending.tool, "workspace_files");
  assert.equal(runs.length, 1);
  assert.match(runs[0]!.prompt, /Be brief\.\n\ncheck the inbox$/);
  assert.equal(toolResult(), undefined); // the call has not returned

  assert.equal((await answer(pending.id, "approved")).status, 200);
  const messages = await eventually(() => {
    const m = (db.prepare("SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id").all(id) as { role: string; content: string }[]).map((r) => ({ ...r }));
    return m.length === 2 ? m : undefined;
  });
  assert.deepEqual(messages, [{ role: "user", content: "check the inbox" }, { role: "assistant", content: "done" }]);
  assert.equal((toolResult() as { reason?: string }).reason, undefined); // not a refusal

  const log = listActivity(db, { ownerId: LOCAL_OWNER, botId: bot.id });
  assert.deepEqual(log.map((e) => (e.kind === "approval" ? `approval:${e.decision}` : (e.detail as { outcome?: string })?.outcome ?? e.action)).reverse(), ["wake", "approval:approved", "ran"]);
  await eventually(() => (jobs()[0]?.status === "succeeded" ? true : undefined));
  assert.deepEqual(jobs(), [{ source: "wake", status: "succeeded", conversation_id: id }], "the run went through the queue, in the chat the call answered with");
});

test("a woken run waits while its bot is busy, then runs in its own chat", async () => {
  const first = await wake({ message: "first" });
  const held = await pendingApproval(); // the first run is held at its tool call, so the bot is busy
  const second = await wake({ message: "second" });
  assert.equal(second.status, 202, "the call is still answered at once");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(runs.length, 1, "one run at a time per bot");
  assert.deepEqual(jobs().map((j) => j.status), ["running", "queued"]);

  await answer(held.id, "approved");
  await answer((await pendingApproval()).id, "approved");
  await eventually(() => (jobs().every((j) => j.status === "succeeded") ? true : undefined));
  assert.deepEqual(runs.map((r) => r.prompt.split("\n").at(-1)), ["first", "second"]);
  assert.deepEqual(jobs().map((j) => j.conversation_id), [first.json.conversationId, second.json.conversationId]);
});

test("the owner's message in a woken chat waits until its queued run has answered, then is answered on its own", async () => {
  await wake({ message: "first" });
  const held = await pendingApproval(); // the bot is busy, so the next woken run waits in line
  const second = await wake({ message: "second" });
  const id = second.json.conversationId as string;
  const early = await fetch(`${base}/api/conversations/${id}/messages?stream=0`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "early" }) });
  assert.equal(early.status, 202, "the message is accepted, and waits");

  await answer(held.id, "approved");
  await answer((await pendingApproval()).id, "approved");
  await eventually(() => (jobs().every((j) => j.status === "succeeded") ? true : undefined));
  const contents = () => (db.prepare("SELECT content FROM messages WHERE conversation_id = ? ORDER BY id").all(id) as { content: string }[]).map((r) => r.content);
  await eventually(() => {
    const pending = db.prepare("SELECT id FROM approvals WHERE status = 'pending'").get() as { id: number } | undefined;
    if (pending) void answer(pending.id, "approved"); // the owner's message follows the bot's rules, which may ask first
    return contents().length === 4 ? true : undefined;
  });
  assert.deepEqual(contents(), ["early", "second", "done", "done"], "the woken message is posted by its run, not taken from the owner's");
  assert.deepEqual(runs.map((r) => r.prompt.split("\n").at(-1)), ["first", "second", "early"], "the woken run answers first");
});

test("a woken run that fails shows in the bell as a failed job, with its bot and the reason", async () => {
  const res = await wake({ message: "please explode" });
  assert.equal(res.status, 202);
  await eventually(() => (jobs()[0]?.status === "failed" ? true : undefined));

  const bell = (await (await fetch(`${base}/api/notifications`)).json()) as Notification[];
  assert.deepEqual(bell, [
    { key: bell[0]!.key, kind: "job_failed", botId: bot.id, text: "please explode: the provider is down", at: bell[0]!.at, conversationId: res.json.conversationId },
  ]);
});

test("a denied tool call in a woken run is refused to the bot, and the run still finishes", async () => {
  const res = await wake({ message: "go" });
  const pending = await pendingApproval();
  await answer(pending.id, "denied");
  await eventually(() => (db.prepare("SELECT 1 AS n FROM messages WHERE role = 'assistant'").get() ? true : undefined));
  assert.equal((runs[0]!.toolResult as { reason: string }).reason, "denied");
  assert.equal(res.status, 202);
});

test("a rule of block still blocks in a woken run, with no approval asked", async () => {
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "workspace_files", rule: "block" });
  await wake({ message: "go" });
  await eventually(() => (db.prepare("SELECT 1 AS n FROM messages WHERE role = 'assistant'").get() ? true : undefined));
  assert.equal((runs[0]!.toolResult as { reason: string }).reason, "blocked");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM approvals").get()!.n, 0);
});

test("a signed call with a bad message or an unknown bot is refused before anything starts", async () => {
  for (const body of ["not json", "[]", "{}", { message: 5 }, { message: "   " }, { message: "x".repeat(20_001) }]) {
    assert.equal((await wake(body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await wake({ message: "hi" }, { botId: UNKNOWN_BOT })).status, 404);
  assert.deepEqual(conversations(), []);
});

test("the wake path is not served when the server has no wake api", async () => {
  const bare = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    bots: { list: () => [] },
    chat: undefined as never,
    settings: undefined as never,
    schedules: undefined as never,
    approvals: undefined as never,
    search: undefined as never,
    memories: undefined as never,
    assets: {},
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => bare.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${(bare.address() as AddressInfo).port}/api/bots/${bot.id}/wake`, { method: "POST", body: "{}" });
    assert.equal(res.status, 404);
  } finally {
    bare.closeAllConnections();
    await new Promise((r) => bare.close(r));
  }
});
