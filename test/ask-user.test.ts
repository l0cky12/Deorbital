import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { checkTool, resolveApproval } from "../src/approvals/approvals.ts";
import { cancelAllPending, getQuestion, listPendingQuestions } from "../src/approvals/questions.ts";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createUsageApi } from "../src/web/usage.ts";
import { createSearch } from "../src/search/search.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const BOB = "bob" as OwnerId;
const OPTIONS = ["Staging", "Production"];

let tmp: string;
let servers: Server[];
let stack: ReturnType<typeof build>;
let bot: Bot;
let other: Bot;

function build() {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const make = (name: string) => bots.create(LOCAL_OWNER, { name, instructions: "", selection: { providerId: provider.id, model: "stub" }, tools: ["ask_user"] });
  return { db, vault, bots, make };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-ask-user-"));
  servers = [];
  stack = build();
  bot = stack.make("alice");
  other = stack.make("other");
});
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  stack.db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const parse = (s: string) => JSON.parse(s) as { ok: boolean; reason?: string; answer?: string };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function serve(providersBase = "http://127.0.0.1:1", owner: OwnerId = LOCAL_OWNER) {
  const { db, vault, bots } = stack;
  const providers = createProviders(db, vault, { openRouter: { baseUrl: providersBase } });
  const toolbox = createToolbox(db, { approvalPollMs: 5 });
  return listen(
    createWebServer({
      owner,
      auth: noSignIn(db, owner),
      bots,
      chat: createChat(db, bots, providers, toolbox),
      settings: createSettingsApi({ vault, bots, providers }),
      schedules: createSchedulesApi({ scheduler: createScheduler(db, createQueue(db), bots) }),
      approvals: createApprovalsApi({ db, bots, key: Buffer.alloc(32) }),
      memories: createMemoriesApi({ memories: createMemories(db), bots }),
      usage: createUsageApi({ db, bots }),
      search: createSearch(db),
      aboutMe: createAboutMe(db),
      assets: {},
      allowedHosts: ["127.0.0.1"],
    }),
  );
}

async function call(base: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text.startsWith("data:") || !text ? undefined : JSON.parse(text), text };
}

/** The bot asks, as its model would. Returns the pending call, and waits until the question is on file. */
async function botAsks(question = "Deploy where?", options: unknown = OPTIONS, opts: { signal?: AbortSignal; ttl?: number; bot?: Bot } = {}) {
  const toolbox = createToolbox(stack.db, { approvalPollMs: 5, questionTtlMs: opts.ttl });
  const call = toolbox.forBot(LOCAL_OWNER, opts.bot ?? bot, opts.signal, { source: "chat" })!.call("ask_user", { question, options });
  while (listPendingQuestions(stack.db, { ownerId: LOCAL_OWNER }).length === 0) await tick();
  return { call, id: listPendingQuestions(stack.db, { ownerId: LOCAL_OWNER })[0]!.id };
}

test("the bot stops at its question, and continues with the option the person picks", async () => {
  const base = await serve();
  const { call: pending, id } = await botAsks();
  let settled = false;
  void pending.then(() => (settled = true));
  await tick(40);
  assert.equal(settled, false, "the call must hold until someone answers");

  const listed = await call(base, "GET", `/api/bots/${bot.id}/questions`);
  assert.deepEqual(listed.json.map((q: { id: number; question: string; options: string[] }) => [q.id, q.question, q.options]), [[id, "Deploy where?", OPTIONS]]);
  assert.deepEqual((await call(base, "GET", `/api/bots/${other.id}/questions`)).json, []);

  const answered = await call(base, "POST", `/api/questions/${id}`, { answer: "Production" });
  assert.equal(answered.status, 200);
  assert.deepEqual(parse(await pending), { ok: true, answer: "Production" });
  assert.deepEqual((await call(base, "GET", `/api/bots/${bot.id}/questions`)).json, []);
});

test("an answer must be one of the options, and counts only once", async () => {
  const base = await serve();
  const { call: pending, id } = await botAsks();

  const wrong = await call(base, "POST", `/api/questions/${id}`, { answer: "Somewhere else" });
  assert.equal(wrong.status, 400);
  assert.equal((await call(base, "POST", `/api/questions/${id}`, {})).status, 400);
  assert.equal(getQuestion(stack.db, { ownerId: LOCAL_OWNER, id })!.status, "pending", "a refused answer leaves the bot waiting");

  assert.equal((await call(base, "POST", `/api/questions/${id}`, { answer: "Staging" })).status, 200);
  const again = await call(base, "POST", `/api/questions/${id}`, { answer: "Production" });
  assert.equal(again.status, 409);
  assert.deepEqual(parse(await pending), { ok: true, answer: "Staging" }, "the first answer stands");
  assert.equal((await call(base, "POST", "/api/questions/9999", { answer: "Staging" })).status, 404);
});

test("a question nobody answers times out, the bot is told, and a late answer is refused", async () => {
  const base = await serve();
  const { call: pending, id } = await botAsks("Deploy where?", OPTIONS, { ttl: 30 });

  assert.equal(parse(await pending).reason, "timed_out");
  const late = await call(base, "POST", `/api/questions/${id}`, { answer: "Staging" });
  assert.equal(late.status, 409);
  assert.match(late.json.error, /no longer waiting/);
  assert.equal(getQuestion(stack.db, { ownerId: LOCAL_OWNER, id })!.answer, null);
});

test("when the run stops waiting, its question is cancelled and a late answer is refused", async () => {
  const base = await serve();
  const abort = new AbortController();
  const { call: pending, id } = await botAsks("Deploy where?", OPTIONS, { signal: abort.signal });

  abort.abort(new Error("browser left"));

  assert.equal(parse(await pending).reason, "cancelled");
  assert.equal(getQuestion(stack.db, { ownerId: LOCAL_OWNER, id })!.status, "cancelled");
  assert.equal((await call(base, "POST", `/api/questions/${id}`, { answer: "Staging" })).status, 409);
});

test("a restart cancels questions left pending, because no run survives it", async () => {
  const base = await serve();
  const { call: pending, id } = await botAsks();

  assert.equal(cancelAllPending(stack.db), 1);
  assert.equal(parse(await pending).reason, "timed_out");

  assert.equal((await call(base, "POST", `/api/questions/${id}`, { answer: "Staging" })).status, 409);
  assert.deepEqual((await call(base, "GET", `/api/bots/${bot.id}/questions`)).json, []);
});

test("a malformed question never reaches the person", async () => {
  const toolbox = createToolbox(stack.db, { approvalPollMs: 5 });
  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
  for (const args of [
    {},
    { question: "", options: OPTIONS },
    { question: "Where?", options: ["only one"] },
    { question: "Where?", options: ["a", "a"] },
    { question: "Where?", options: ["a", 2] },
    { question: "Where?", options: ["a", "b", "c", "d", "e", "f", "g"] },
    { question: "x".repeat(501), options: OPTIONS },
  ]) {
    assert.equal(parse(await set.call("ask_user", args)).reason, "invalid_input", JSON.stringify(args).slice(0, 60));
  }
  assert.deepEqual(listPendingQuestions(stack.db, { ownerId: LOCAL_OWNER }), []);
});

test("a person's answers apply only to their own questions", async () => {
  const { call: pending, id } = await botAsks();
  const bob = await serve(undefined, BOB);
  assert.equal((await call(bob, "POST", `/api/questions/${id}`, { answer: "Staging" })).status, 404);
  assert.deepEqual((await call(bob, "GET", "/api/notifications")).json, []);
  assert.equal(getQuestion(stack.db, { ownerId: LOCAL_OWNER, id })!.status, "pending");
  cancelAllPending(stack.db);
  await pending;
});

test("the notification list shows what waits on the person, and the latest finished jobs", async () => {
  const base = await serve();
  const approval = checkTool(stack.db, { ownerId: LOCAL_OWNER, botId: other.id, tool: "web_browse", summary: "Read https://example.com" });
  assert.equal(approval.outcome, "pending");
  const { call: pending, id } = await botAsks();
  const job = (status: string, error: string | null, prompt: string, finished: string) =>
    stack.db
      .prepare("INSERT INTO jobs (owner_id, bot_id, prompt, status, error, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(LOCAL_OWNER, bot.id, prompt, status, error, "2000-01-01T00:00:00.000Z", finished);
  job("succeeded", null, "Summarize the inbox", "2999-01-01T00:00:00.000Z");
  job("failed", "the provider said no", "Draft the report", "2999-01-02T00:00:00.000Z");
  job("cancelled", null, "Ignored", "2999-01-03T00:00:00.000Z");

  const list = (await call(base, "GET", "/api/notifications")).json as { kind: string; botId: string; text: string }[];
  const shown = list.map((n) => [n.kind, n.text]);
  assert.deepEqual(shown.slice(0, 2), [
    ["job_failed", "Draft the report: the provider said no"],
    ["job_done", "Summarize the inbox"],
  ]);
  assert.deepEqual(shown.slice(2).sort(), [
    ["needs_approval", "Read https://example.com"],
    ["question", "Deploy where?"],
  ]);
  assert.deepEqual(list.find((n) => n.kind === "question")!.botId, bot.id);
  assert.deepEqual(list.find((n) => n.kind === "needs_approval")!.botId, other.id);

  // Answering clears the waiting items. Finished jobs stay as history.
  await call(base, "POST", `/api/questions/${id}`, { answer: "Staging" });
  await pending;
  resolveApproval(stack.db, { ownerId: LOCAL_OWNER, id: approval.outcome === "pending" ? approval.approvalId : 0, decision: "denied" });
  const after = (await call(base, "GET", "/api/notifications")).json as { kind: string }[];
  assert.deepEqual(after.map((n) => n.kind), ["job_failed", "job_done"]);
});

test("through the real chat: the model asks mid-run, the person picks, and the reply uses the answer", async () => {
  const seen: unknown[] = [];
  const orBase = await listen(
    createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const wire = JSON.parse(body) as { messages: { role: string; content?: string }[] };
        seen.push(wire);
        const answered = wire.messages.findLast((m) => m.role === "tool");
        const message = answered
          ? { role: "assistant", content: `Deploying to ${(JSON.parse(answered.content!) as { answer: string }).answer}.` }
          : { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "Deploy where?", options: OPTIONS }) } }] };
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
      });
    }),
  );
  const base = await serve(orBase);
  const conv = (await call(base, "POST", `/api/bots/${bot.id}/conversations`)).json as { id: string };

  const reply = call(base, "POST", `/api/conversations/${conv.id}/messages`, { content: "Ship it." });
  const { id } = await (async () => {
    for (;;) {
      const [q] = listPendingQuestions(stack.db, { ownerId: LOCAL_OWNER });
      if (q) return q;
      await tick();
    }
  })();
  assert.equal((await call(base, "POST", `/api/questions/${id}`, { answer: "Production" })).status, 200);

  const out = await reply;
  assert.equal(out.status, 200);
  assert.match(out.text, /Deploying to Production\./);
  assert.equal(seen.length, 2);
});
