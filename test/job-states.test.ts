import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import type { ConversationId } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createQueue, type JobStatus } from "../src/queue/queue.ts";
import { startWorker } from "../src/queue/worker.ts";

// Every cell of the job-state tables: what recover(), failDelegated() and a worker tick do to a job in each state.

let tmp: string;
let db: DatabaseSync;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-job-states-"));
  db = openDb(join(tmp, "app.db"));
});
afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const owner = LOCAL_OWNER;
const STATES: JobStatus[] = ["queued", "running", "awaiting_approval", "succeeded", "failed", "cancelled"];
type Kind = "scheduled" | "handoff";

/** A job in exactly `status`, written straight to the table so the test does not depend on how the app gets there. */
function put(kind: Kind, status: JobStatus, botId = "b1", prompt = `${kind} ${status}`): number {
  const started = status === "queued" ? null : "2026-01-01T00:00:00.000Z";
  const finished = ["succeeded", "failed", "cancelled"].includes(status) ? "2026-01-01T00:00:01.000Z" : null;
  const row = db
    .prepare(
      `INSERT INTO jobs (owner_id, bot_id, prompt, status, approval_id, error, source, delegated_by, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(owner, botId, prompt, status, status === "awaiting_approval" ? 1 : null, status === "failed" ? "broke" : null, kind === "handoff" ? "handoff" : "schedule", kind === "handoff" ? "boss" : null, started, finished) as { id: number };
  return row.id;
}
const statusOf = (id: number): JobStatus => (db.prepare("SELECT status FROM jobs WHERE id = ?").get(id) as { status: JobStatus }).status;
const lineOf = (botId = "b1"): string[] =>
  (db.prepare("SELECT prompt, status FROM jobs WHERE bot_id = ? ORDER BY id").all(botId) as { prompt: string; status: string }[]).map((j) => `${j.prompt}:${j.status}`);

/** A chat that answers at once and remembers what it was asked. */
function fakeChat(asked: string[]) {
  let n = 0;
  return {
    start: () => ({ id: `chat-${++n}` as ConversationId }),
    update: () => undefined,
    messages: () => [],
    send: async (_o: unknown, _id: unknown, prompt: string) => {
      asked.push(prompt);
      return { assistant: { stopped: false } };
    },
    regenerate: async () => ({ assistant: { stopped: false } }),
    replies: () => [],
  } as never;
}

/** One pass of the worker: it claims what it may, and every run it starts finishes. */
async function tick(queue = createQueue(db)): Promise<string[]> {
  const asked: string[] = [];
  const stop = startWorker({ db, queue, chat: fakeChat(asked) }, 1_000_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  stop();
  return asked;
}

/** What `op` does to a single job that starts in each state. */
async function table(kind: Kind, op: (queue: ReturnType<typeof createQueue>) => unknown | Promise<unknown>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const state of STATES) {
    db.exec("DELETE FROM jobs");
    const id = put(kind, state);
    await op(createQueue(db));
    out[state] = statusOf(id);
  }
  return out;
}

test("recover() requeues a running or awaiting job of either kind and leaves every other state alone", async () => {
  const unchanged = Object.fromEntries(STATES.map((s) => [s, s]));
  const expected = { ...unchanged, running: "queued", awaiting_approval: "queued" };
  assert.deepEqual(await table("scheduled", (q) => q.recover()), expected);
  assert.deepEqual(await table("handoff", (q) => q.recover()), expected);
});

test("failDelegated() fails a handed-over job that has not finished, and never touches a scheduled one", async () => {
  const unchanged = Object.fromEntries(STATES.map((s) => [s, s]));
  assert.deepEqual(await table("scheduled", (q) => q.failDelegated("interrupted by restart").length), unchanged);
  assert.deepEqual(await table("handoff", (q) => q.failDelegated("interrupted by restart").length), {
    ...unchanged,
    queued: "failed",
    running: "failed",
    awaiting_approval: "failed",
  });
});

test("a worker tick runs a free bot's queued scheduled job to the end, and leaves every other job where it is", async () => {
  const unchanged = Object.fromEntries(STATES.map((s) => [s, s]));
  assert.deepEqual(await table("scheduled", () => tick()), { ...unchanged, queued: "succeeded" });
  assert.deepEqual(await table("handoff", () => tick()), unchanged, "a handed-over job is only ever started by the bot that handed it over");
});

test("a scheduled job waits behind a handed-over job and is never started ahead of it", async () => {
  put("handoff", "queued", "b1", "handed over");
  put("scheduled", "queued", "b1", "scheduled");
  assert.deepEqual(await tick(), []);
  assert.deepEqual(lineOf(), ["handed over:queued", "scheduled:queued"]);
});

test("a scheduled job behind a handed-over job runs once the handoff has run, and does not stay stuck", async () => {
  const handed = put("handoff", "queued", "b1", "handed over");
  put("scheduled", "queued", "b1", "scheduled");
  const queue = createQueue(db);
  assert.equal(queue.claim({ ownerId: owner, id: handed })!.status, "running", "the bot that handed it over starts it");
  assert.deepEqual(await tick(queue), [], "the bot is busy with the handoff");
  queue.finish({ ownerId: owner, id: handed, outcome: { status: "succeeded", summary: "done" } });
  assert.deepEqual(await tick(queue), ["scheduled"]);
  assert.deepEqual(lineOf(), ["handed over:succeeded", "scheduled:succeeded"]);
});

test("a handed-over job cut off by a restart does not hold up the line, in either startup order", async () => {
  for (const order of [["failDelegated", "recover"], ["recover", "failDelegated"]] as const) {
    db.exec("DELETE FROM jobs");
    put("handoff", "running", "b1", "handed over");
    put("scheduled", "queued", "b1", "scheduled");
    const queue = createQueue(db);
    for (const step of order) (step === "recover" ? queue.recover() : queue.failDelegated("interrupted by restart"));
    assert.deepEqual(lineOf(), ["handed over:failed", "scheduled:queued"], order.join(" then "));
    assert.deepEqual(await tick(queue), ["scheduled"], order.join(" then "));
    assert.deepEqual(lineOf(), ["handed over:failed", "scheduled:succeeded"], order.join(" then "));
  }
});

test("a scheduled job cut off by a restart goes back to the front of its line, ahead of one queued after it", async () => {
  put("scheduled", "running", "b1", "cut off");
  put("scheduled", "queued", "b1", "later");
  const queue = createQueue(db);
  queue.failDelegated("interrupted by restart");
  assert.equal(queue.recover(), 1);
  assert.deepEqual(await tick(queue), ["cut off"]);
  assert.deepEqual(await tick(queue), ["later"]);
});

test("a handoff may start ahead of an older scheduled job, because the bot that handed it over is waiting for it", () => {
  const older = put("scheduled", "queued", "b1", "scheduled");
  const handed = put("handoff", "queued", "b1", "handed over");
  const queue = createQueue(db);
  assert.equal(queue.claim({ ownerId: owner, id: handed })!.status, "running");
  assert.equal(statusOf(older), "queued", "the scheduled job loses nothing: it runs next");
  queue.finish({ ownerId: owner, id: handed, outcome: { status: "succeeded", summary: "done" } });
  assert.equal(queue.claimNext({ ownerId: owner, botId: "b1" })!.id, older);
});
