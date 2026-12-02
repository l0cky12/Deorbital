import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setRule } from "../src/approvals/approvals.ts";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler, type Schedule, type Scheduler } from "../src/scheduler/scheduler.ts";
import { recordUsage, setCap } from "../src/usage/usage.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

// The whole app, started the way `npm start` starts it, against a fake OpenRouter on localhost.

const PROMPT = "Check the nightly build.";
const REPLY = "The nightly build passed.";

type Completion = { messages: { role: string; content?: string }[]; tools?: unknown[] };

let tmp: string;
let fake: Server;
let fakeUrl: string;
/** Every completion request the fake received. */
let asked: Completion[];
/** While true the fake never answers, like a provider that is still thinking. */
let hang: boolean;
/** While true the fake answers only when its answer is taken from `held` and called. */
let hold: boolean;
let held: (() => void)[];
let apps: ChildProcess[];

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-scheduled-"));
  asked = [];
  hang = false;
  hold = false;
  held = [];
  apps = [];
  fake = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const completion = JSON.parse(body) as Completion;
      asked.push(completion);
      if (hang) return;
      // With tools: ask for one harmless call first, then answer once its result is back.
      const toolCall = completion.tools && !completion.messages.some((m) => m.role === "tool");
      const message = toolCall
        ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "workspace_files", arguments: '{"op":"list"}' } }] }
        : { role: "assistant", content: REPLY };
      const reply = () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } }));
      };
      if (hold) held.push(reply);
      else reply();
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const app of apps) if (app.exitCode === null && app.signalCode === null) app.kill("SIGKILL");
  fake.closeAllConnections();
  await new Promise((resolve) => fake.close(resolve));
  rmSync(tmp, { recursive: true, force: true });
});

/**
 * A bot on the fake OpenRouter, with a schedule for it that is already due. `spent` is what it spent today against a $1 cap.
 * `also` adds more to the same database.
 */
function seed(tools: "workspace_files"[], spent?: number, also?: (scheduler: Scheduler, bot: Bot) => void): Bot {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const provider = vault.add(LOCAL_OWNER, { name: "OpenRouter", kind: "openrouter", apiKey: "test-key" });
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const bot = bots.create(LOCAL_OWNER, { name: "Builder", instructions: "Be brief.", selection: { providerId: provider.id, model: "m" }, tools });
  for (const tool of tools) setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool, rule: "allow" });
  if (spent !== undefined) {
    setCap(db, LOCAL_OWNER, bot.id, 1);
    recordUsage(db, { ownerId: LOCAL_OWNER, botId: bot.id, conversationId: "earlier", usage: { inputTokens: 1, outputTokens: 1, costUsd: spent } });
  }
  const scheduler = createScheduler(db, createQueue(db), bots);
  scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 8 * * *", prompt: PROMPT });
  db.exec("UPDATE schedules SET next_run_at = '2000-01-01T00:00:00.000Z'");
  also?.(scheduler, bot);
  db.close();
  return bot;
}

/** Start the app on a free port. Resolves with its address once it listens. */
async function start(): Promise<string> {
  const app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0", DEORBITAL_OPENROUTER_URL: fakeUrl },
    stdio: ["ignore", "pipe", "inherit"],
  });
  apps.push(app);
  return new Promise((resolve, reject) => {
    let out = "";
    app.stdout!.on("data", (d) => {
      out += d;
      const m = /running at (http:\/\/[^\s]+)/.exec(out);
      if (m) resolve(m[1]!);
    });
    app.on("exit", (code) => reject(new Error(`the app exited (${code}) before it listened: ${out}`)));
  });
}

async function until<T>(what: string, check: () => T | undefined | Promise<T | undefined>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

type Note = { key: string; kind: string; botId: string; text: string; conversationId?: string };
const get = async <T>(base: string, path: string): Promise<T> => (await fetch(base + path)).json() as Promise<T>;
const notes = (base: string) => get<Note[]>(base, "/api/notifications");
/** Read the app's database from outside, as the owner's records stand now. */
function read<T>(sql: string): T[] {
  const db = new DatabaseSync(join(tmp, "app.db"), { readOnly: true });
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }) as T);
  } finally {
    db.close();
  }
}
const jobs = () => read<{ id: number; status: string }>("SELECT id, status FROM jobs ORDER BY id");

test("a due schedule runs its prompt in a new chat named after it, asks before a tool it allows, and finishes the job", async () => {
  const bot = seed(["workspace_files"]);
  const base = await start();

  // Nobody is at the keyboard, so even an allowed tool waits for the owner.
  const approval = await until("the approval request", async () => (await notes(base)).find((n) => n.kind === "needs_approval"));
  assert.equal(approval.botId, bot.id);
  assert.equal(asked.length, 1, "the run is waiting on the owner, not asking the model again");
  assert.match(asked[0]!.messages[0]!.content!, new RegExp(PROMPT.replace(".", "\\.")));
  const answered = await fetch(`${base}/api/approvals/${approval.key.split(":")[1]}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decision: "approved" }),
  });
  assert.equal(answered.status, 200);

  const done = await until("the finished job", async () => (await notes(base)).find((n) => n.kind === "job_done"));
  assert.equal(done.text, PROMPT);
  assert.deepEqual(jobs(), [{ id: Number(done.key.split(":")[1]), status: "succeeded" }]);

  const chats = await get<{ id: string; title: string }[]>(base, `/api/bots/${bot.id}/conversations`);
  assert.deepEqual(chats.map((c) => [c.id, c.title]), [[done.conversationId, "Scheduled (0 8 * * *): Check the nightly build."]]);
  const messages = await get<{ role: string; content: string }[]>(base, `/api/conversations/${done.conversationId}/messages`);
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [["user", PROMPT], ["assistant", REPLY]]);
});

test("a job cut off by a restart is recovered and answered once, in the chat it started in", async () => {
  const bot = seed([]);
  hang = true;
  await start();
  await until("the run to reach the provider", () => (asked.length === 1 ? true : undefined));
  assert.deepEqual(jobs().map((j) => j.status), ["running"]);
  const killed = apps[0]!;
  killed.kill("SIGKILL");
  await new Promise((resolve) => killed.once("exit", resolve));
  assert.deepEqual(jobs().map((j) => j.status), ["running"], "the job is stuck where the crash left it");

  hang = false;
  fake.closeAllConnections();
  const base = await start();
  const done = await until("the recovered job", async () => (await notes(base)).find((n) => n.kind === "job_done"));
  assert.deepEqual(jobs().map((j) => j.status), ["succeeded"], "the same job ran again; the schedule did not add another");
  assert.equal(asked.length, 2);

  const chats = await get<{ id: string }[]>(base, `/api/bots/${bot.id}/conversations`);
  assert.deepEqual(chats.map((c) => c.id), [done.conversationId]);
  const messages = await get<{ role: string; content: string }[]>(base, `/api/conversations/${done.conversationId}/messages`);
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [["user", PROMPT], ["assistant", REPLY]], "the prompt is posted once");
});

test("a bot over its daily cap does not run a scheduled job: the job fails and leaves an alert", async () => {
  seed([], 1.5);
  const base = await start();
  const failed = await until("the failed job", async () => (await notes(base)).find((n) => n.kind === "job_failed"));
  assert.match(failed.text, /reached its daily cap/);
  assert.equal(asked.length, 0, "the provider was never asked");
  const id = failed.key.split(":")[1];
  assert.deepEqual(read<{ kind: string; subject_id: string }>("SELECT kind, subject_id FROM alerts WHERE kind = 'job_failed'"), [{ kind: "job_failed", subject_id: id }]);
});

test("run now on a schedule that is off waits behind the bot's running job, then answers in a new chat named after it", async () => {
  const WEEKLY = "Write the weekly summary.";
  let weekly!: Schedule;
  const bot = seed([], undefined, (scheduler, b) => {
    weekly = scheduler.create(LOCAL_OWNER, { botId: b.id, cron: "0 17 * * 5", prompt: WEEKLY });
    weekly = scheduler.setEnabled(LOCAL_OWNER, weekly.id, false)!;
  });
  hold = true;
  const base = await start();
  await until("the due run to reach the provider", () => (held.length === 1 ? true : undefined));

  const pressed = await fetch(`${base}/api/schedules/${weekly.id}/run`, { method: "POST" });
  assert.equal(pressed.status, 202);
  const { job } = (await pressed.json()) as { job: { id: number; status: string } };
  assert.equal(job.status, "queued");
  type Listed = Schedule & { inLine: string | null };
  const listed = async () => (await get<{ schedules: Listed[] }>(base, `/api/bots/${bot.id}/schedules`)).schedules;
  await new Promise((r) => setTimeout(r, 1_200)); // past the worker's next tick (every second): the bot is busy, so it must not start
  const byPrompt = (rows: Listed[]) => Object.fromEntries(rows.map((s) => [s.prompt, s.inLine]));
  assert.deepEqual(byPrompt(await listed()), { [PROMPT]: "running", [WEEKLY]: "queued" });
  assert.equal(held.length, 1, "the provider has not been asked for the run now job");

  hold = false;
  for (const reply of held.splice(0)) reply();
  const done = await until("the run now job", async () => (await notes(base)).find((n) => n.kind === "job_done" && n.key === `job:${job.id}`));
  assert.deepEqual(jobs().map((j) => j.status), ["succeeded", "succeeded"]);

  const after = (await listed()).find((s) => s.id === weekly.id)!;
  assert.deepEqual([after.enabled, after.nextRunAt, after.inLine], [false, weekly.nextRunAt, null], "still off, next run unchanged");
  const chats = await get<{ id: string; title: string }[]>(base, `/api/bots/${bot.id}/conversations`);
  assert.deepEqual(chats.find((c) => c.id === done.conversationId)?.title, "Scheduled (0 17 * * 5): Write the weekly summary.");
  const messages = await get<{ role: string; content: string }[]>(base, `/api/conversations/${done.conversationId}/messages`);
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [["user", WEEKLY], ["assistant", REPLY]]);
});
