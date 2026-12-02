import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createMemories } from "../src/memory/memory.ts";
import { listNotifications, type Notification } from "../src/notifications/notifications.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createQueue, type Job } from "../src/queue/queue.ts";
import { startWorker } from "../src/queue/worker.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSearch } from "../src/search/search.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { recordUsage, setCap } from "../src/usage/usage.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { createUsageApi } from "../src/web/usage.ts";

/** The key the vault holds. The fake OpenRouter below echoes it back in its error text. */
const KEY = "sk-or-v1-bell-test-0123456789abcdef";
/** Markup in a provider's error text. The bell must show it as text. */
const MARKUP = `<img src=x onerror="alert(1)">`;

let tmp: string;
let closers: (() => void | Promise<void>)[];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-bell-"));
  closers = [];
});
afterEach(async () => {
  for (const close of closers.reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * A stand-in for OpenRouter. Model `broken` answers 401 and repeats the request's Authorization header and some
 * markup in its error, as a careless provider might. Model `limited` is rate limited for an hour. Any other
 * model answers "fine".
 */
async function fakeOpenRouter(): Promise<string> {
  return listen(
    createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const { model } = JSON.parse(body) as { model: string };
        res.setHeader("Content-Type", "application/json");
        if (model === "broken") {
          res.statusCode = 401;
          return res.end(JSON.stringify({ error: { message: `rejected ${req.headers.authorization} ${MARKUP}` } }));
        }
        if (model === "limited") {
          res.statusCode = 429;
          res.setHeader("Retry-After", "3600");
          return res.end(JSON.stringify({ error: { message: "slow down" } }));
        }
        res.end(JSON.stringify({ choices: [{ message: { content: "fine" } }] }));
      });
    }),
  );
}

/** The app with a real chat, queue worker and providers, served over HTTP, talking to the fake OpenRouter. */
async function app(owner: OwnerId = LOCAL_OWNER) {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: KEY });
  const providers = createProviders(db, vault, { openRouter: { baseUrl: await fakeOpenRouter() } });
  const chat = createChat(db, bots, providers, createToolbox(db, { approvalPollMs: 5 }));
  const queue = createQueue(db);
  closers.push(startWorker({ db, queue, chat }, 5));
  const base = await listen(
    createWebServer({
      owner,
      auth: noSignIn(db, owner),
      bots,
      chat,
      settings: createSettingsApi({ vault, bots, providers }),
      schedules: createSchedulesApi({ scheduler: createScheduler(db, queue, bots) }),
      approvals: createApprovalsApi({ db, bots, key: Buffer.alloc(32) }),
      memories: createMemoriesApi({ memories: createMemories(db), bots }),
      usage: createUsageApi({ db, bots }),
      search: createSearch(db),
      aboutMe: createAboutMe(db),
      assets: {},
      allowedHosts: ["127.0.0.1"],
    }),
  );

  const bot = (name: string, model: string): Bot =>
    bots.create(LOCAL_OWNER, { name, instructions: "", selection: { providerId: provider.id, model }, tools: [] });
  /** Send a chat message as the owner would. Resolves when the turn ends, however it ends. */
  const say = async (b: Bot, text: string): Promise<void> => {
    await chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, b.id).id, text).catch(() => undefined);
  };
  /** Queue a job the way a schedule does, and wait for it to finish. */
  const scheduled = async (b: Bot, prompt: string): Promise<Job> => {
    const { id } = queue.enqueue({ ownerId: LOCAL_OWNER, botId: b.id, prompt, source: "schedule" });
    for (const deadline = Date.now() + 5_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 5))) {
      const job = queue.get(LOCAL_OWNER, id)!;
      if (["succeeded", "failed", "cancelled"].includes(job.status)) return job;
    }
    throw new Error(`job ${id} did not finish`);
  };
  const bell = async (): Promise<Notification[]> => (await fetch(`${base}/api/notifications`)).json() as Promise<Notification[]>;
  return { db, vault, chat, providers, bot, say, scheduled, bell };
}

test("with nothing failed, nothing waiting and no jobs, the bell is empty", async () => {
  const a = await app();
  a.bot("Quiet", "fine");
  assert.deepEqual(await a.bell(), []);
});

test("a provider error shows with its bot and the reason, as plain text with the key hidden", async () => {
  const a = await app();
  const scout = a.bot("Scout", "broken");
  await a.say(scout, "hello");

  const [note, ...rest] = await a.bell();
  assert.deepEqual(rest, []);
  assert.equal(note!.kind, "provider_error");
  assert.equal(note!.botId, scout.id);
  assert.equal(note!.key.startsWith("alert:"), true);
  assert.equal(note!.text, `broken: OpenRouter 401: rejected Bearer [key hidden] ${MARKUP}`, "the markup is kept as the provider wrote it, for the page to show as text");
  assert.equal(JSON.stringify(await a.bell()).includes(KEY), false, "the key never reaches the bell");
  assert.equal(JSON.stringify(a.db.prepare("SELECT * FROM alerts").all()).includes(KEY), false, "nor the stored alert");
});

test("a reached cap shows with its bot and the reason, once a day", async () => {
  const a = await app();
  const spender = a.bot("Spender", "fine");
  setCap(a.db, LOCAL_OWNER, spender.id, 0.01);
  recordUsage(a.db, { ownerId: LOCAL_OWNER, botId: spender.id, conversationId: "c", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.02 } });
  await a.say(spender, "one more");
  await a.say(spender, "and another");

  const notes = await a.bell();
  assert.deepEqual(notes.map((n) => [n.kind, n.botId]), [["cap_reached", spender.id]]);
  assert.match(notes[0]!.text, /^Spender reached its daily cap of \$0\.01 \(\$0\.02 spent today\) and was stopped\./);
});

test("a scheduled run that fails shows once, as the failed job with its reason, and the key stays hidden there too", async () => {
  const a = await app();
  const scout = a.bot("Scout", "broken");
  const job = await a.scheduled(scout, "Check the feeds");
  assert.equal(job.status, "failed");

  const notes = await a.bell();
  assert.deepEqual(notes.map((n) => [n.kind, n.botId]), [["job_failed", scout.id]], "not again as a provider error");
  assert.equal(notes[0]!.text, `Check the feeds: OpenRouter 401: rejected Bearer [key hidden] ${MARKUP}`);
});

test("a scheduled run stopped by the cap shows once, as the failed job", async () => {
  const a = await app();
  const spender = a.bot("Spender", "fine");
  setCap(a.db, LOCAL_OWNER, spender.id, 0.01);
  recordUsage(a.db, { ownerId: LOCAL_OWNER, botId: spender.id, conversationId: "c", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.02 } });
  assert.equal((await a.scheduled(spender, "Daily digest")).status, "failed");

  const notes = await a.bell();
  assert.deepEqual(notes.map((n) => [n.kind, n.botId]), [["job_failed", spender.id]], "not again as a reached cap");
  assert.match(notes[0]!.text, /^Daily digest: Spender reached its daily cap/);
});

test("a provider error the fallback saved still shows, saying so, next to the job that succeeded", async () => {
  const a = await app();
  const scout = a.bot("Scout", "limited");
  a.providers.setFallback(LOCAL_OWNER, { providerId: scout.selection.providerId, model: "fine" });
  assert.equal((await a.scheduled(scout, "Morning news")).status, "succeeded");

  const notes = await a.bell();
  assert.deepEqual(notes.map((n) => n.kind).sort(), ["job_done", "provider_error"]);
  const error = notes.find((n) => n.kind === "provider_error")!;
  assert.equal(error.botId, scout.id);
  assert.match(error.text, /^limited: answered 429 and asked for a 3600s wait.* The fallback model \(fine\) answered instead\.$/);
});

test("a woken run on an OpenRouter bot does not fall back to a CLI model, whose tools skip the approval every woken tool call needs", async () => {
  const a = await app();
  const scout = a.bot("Scout", "limited");
  const cli = a.vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  a.providers.setFallback(LOCAL_OWNER, { providerId: cli.id, model: "sonnet" });
  const id = a.chat.start(LOCAL_OWNER, scout.id).id;
  await assert.rejects(a.chat.send(LOCAL_OWNER, id, "from outside", { source: "wake" }), /3600s wait/);

  const [error] = (await a.bell()).filter((n) => n.kind === "provider_error");
  assert.doesNotMatch(error!.text, /fallback/, "the CLI fallback was not tried");
});

test("an alert from a failed job shows again once twenty newer jobs push that job off the list", async () => {
  const a = await app();
  const spender = a.bot("Spender", "fine");
  setCap(a.db, LOCAL_OWNER, spender.id, 0.01);
  recordUsage(a.db, { ownerId: LOCAL_OWNER, botId: spender.id, conversationId: "c", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.02 } });
  await a.scheduled(spender, "Capped digest");
  assert.deepEqual((await a.bell()).map((n) => n.kind), ["job_failed"]);

  const insert = a.db.prepare(
    "INSERT INTO jobs (owner_id, bot_id, prompt, status, source, started_at, finished_at) VALUES (?, ?, ?, 'succeeded', 'schedule', '2999-01-01T00:00:00.000Z', ?)",
  );
  for (let i = 0; i < 20; i++) insert.run(LOCAL_OWNER, spender.id, `later ${i}`, `2999-01-01T00:00:${String(i).padStart(2, "0")}.000Z`);
  const kinds = (await a.bell()).map((n) => n.kind);
  assert.equal(kinds.includes("job_failed"), false);
  assert.equal(kinds.filter((k) => k === "cap_reached").length, 1, "the failure still shows, once");
});

test("failures of every kind come newest first, and another owner sees none of them", async () => {
  const a = await app();
  const scout = a.bot("Scout", "broken");
  const spender = a.bot("Spender", "fine");
  await a.scheduled(scout, "First, a failed job");
  await a.say(scout, "then a provider error");
  setCap(a.db, LOCAL_OWNER, spender.id, 0.01);
  recordUsage(a.db, { ownerId: LOCAL_OWNER, botId: spender.id, conversationId: "c", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.02 } });
  await a.say(spender, "then a cap");

  const notes = await a.bell();
  assert.deepEqual(notes.map((n) => n.kind), ["cap_reached", "provider_error", "job_failed"]);
  const times = notes.map((n) => n.at);
  assert.deepEqual(times, [...times].sort().reverse());

  a.db.prepare("INSERT INTO users (id, name) VALUES ('bob', 'Bob')").run();
  assert.deepEqual(listNotifications(a.db, { ownerId: "bob" as OwnerId }), []);
});

test("upgrading keeps cap alerts with their bot, leaves out bot-less provider alerts, and drops the per-alert read state", () => {
  const before = join(tmp, "migrations-before");
  mkdirSync(before);
  for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f < "0014_alert_bots")) copyFileSync(join(MIGRATIONS_DIR, f), join(before, f));
  const db = new DatabaseSync(join(tmp, "old.db"));
  closers.push(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, before);
  const owner = LOCAL_OWNER;
  db.exec(`INSERT INTO jobs (owner_id, bot_id, prompt, status, error, started_at, finished_at)
             VALUES ('${owner}', 'b1', 'digest', 'failed', 'boom', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z');
           INSERT INTO alerts (owner_id, kind, subject_id, message, read_at) VALUES ('${owner}', 'job_failed', '1', 'boom', '2026-12-01T00:00:02.000Z');
           INSERT INTO alerts (owner_id, kind, subject_id, message) VALUES ('${owner}', 'provider_error', 'p1', 'down');
           INSERT INTO alerts (owner_id, kind, subject_id, message) VALUES ('${owner}', 'cap_reached', 'b2', 'Spender reached its daily cap');`);

  assert.equal(migrate(db)[0], "0014_alert_bots.sql", "later migrations may follow");
  const rows = db.prepare("SELECT kind, bot_id, job_id FROM alerts ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { kind: "job_failed", bot_id: null, job_id: null },
    { kind: "provider_error", bot_id: null, job_id: null },
    { kind: "cap_reached", bot_id: "b2", job_id: null },
  ]);
  const columns = (db.prepare("PRAGMA table_info(alerts)").all() as { name: string }[]).map((c) => c.name);
  assert.equal(columns.includes("read_at"), false);
  assert.deepEqual(
    listNotifications(db, { ownerId: owner }).map((n) => [n.kind, n.botId]),
    [["cap_reached", "b2"], ["job_failed", "b1"]],
    "the failed job shows from the jobs table, and the provider alert that names no bot is left out",
  );
  db.exec(`INSERT INTO alerts (owner_id, kind, subject_id, message, bot_id) VALUES ('${owner}', 'watch_off', 'w1', 'turned off', 'b1')`); // the rebuilt table takes the new kind
  assert.equal(db.prepare("SELECT count(*) AS n FROM alerts").get()!.n, 4, "no alert was lost in the rebuild");
});
