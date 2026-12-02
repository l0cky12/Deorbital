import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createQueue, type Job, type QueueHooks } from "../src/queue/queue.ts";

let tmp: string;
let dbPath: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-queue-"));
  dbPath = join(tmp, "app.db");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const ownerId = LOCAL_OWNER;
const bot = (botId: string) => ({ ownerId, botId });
const statuses = (jobs: Job[]) => jobs.map((j) => `${j.prompt}:${j.status}`);

test("a busy bot holds the next job until it is free, and bots do not block each other", () => {
  const q = createQueue(openDb(dbPath));
  q.enqueue({ ownerId, botId: "b1", prompt: "one", source: "schedule" });
  q.enqueue({ ownerId, botId: "b1", prompt: "two", source: "schedule" });
  q.enqueue({ ownerId, botId: "b2", prompt: "other bot", source: "schedule" });

  const first = q.claimNext(bot("b1"))!;
  assert.equal(first.prompt, "one");
  assert.equal(q.claimNext(bot("b1")), null, "b1 is busy");
  assert.equal(q.claimNext(bot("b2"))!.prompt, "other bot", "b2 is free");

  q.finish({ ownerId, id: first.id, outcome: { status: "succeeded" } });
  assert.equal(q.claimNext(bot("b1"))!.prompt, "two");
  assert.equal(q.claimNext(bot("b1")), null);
});

test("a job waiting on an approval keeps its bot busy, and resumes", () => {
  const q = createQueue(openDb(dbPath));
  const a = q.enqueue({ ownerId, botId: "b1", prompt: "a", source: "schedule" });
  q.enqueue({ ownerId, botId: "b1", prompt: "b", source: "schedule" });
  q.claimNext(bot("b1"));

  assert.equal(q.awaitApproval({ ownerId, id: a.id, approvalId: 7 }), true);
  assert.equal(q.get(ownerId, a.id)!.status, "awaiting_approval");
  assert.equal(q.claimNext(bot("b1")), null, "still busy while a person decides");

  assert.equal(q.resume({ ownerId, id: a.id }), true);
  assert.equal(q.resume({ ownerId, id: a.id }), false, "resume only applies to an awaiting job");
  const done = q.finish({ ownerId, id: a.id, outcome: { status: "succeeded" } })!;
  assert.equal(done.approvalId, 7, "the job keeps the link to its approval");
});

test("status lifecycle: finished jobs are final, failures carry their error, queued jobs can be cancelled", () => {
  const q = createQueue(openDb(dbPath));
  const a = q.enqueue({ ownerId, botId: "b1", prompt: "a", source: "schedule" });
  const b = q.enqueue({ ownerId, botId: "b1", prompt: "b", source: "schedule" });
  assert.equal(a.status, "queued");
  assert.equal(a.startedAt, null);

  assert.equal(q.finish({ ownerId, id: a.id, outcome: { status: "succeeded" } }), null, "cannot succeed before it runs");
  q.claimNext(bot("b1"));
  assert.equal(q.get(ownerId, a.id)!.startedAt !== null, true);
  const failed = q.finish({ ownerId, id: a.id, outcome: { status: "failed", error: "provider 429" } })!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "provider 429");
  assert.equal(failed.finishedAt !== null, true);

  assert.equal(q.finish({ ownerId, id: a.id, outcome: { status: "succeeded" } }), null, "a finished job stays finished");
  assert.equal(q.finish({ ownerId, id: a.id, outcome: { status: "cancelled" } }), null);

  assert.equal(q.finish({ ownerId, id: b.id, outcome: { status: "cancelled" } })!.status, "cancelled");
  assert.equal(q.claimNext(bot("b1")), null, "a cancelled job is skipped");
});

test("hooks fire after each state change, once, with the saved job", () => {
  const events: string[] = [];
  const db = openDb(dbPath);
  const hooks: QueueHooks = {
    onStart: (j) => events.push(`start ${j.id} ${createQueue(db).get(ownerId, j.id)!.status}`),
    onFinish: (j) => events.push(`finish ${j.id} ${j.status} ${j.error ?? ""}`.trim()),
  };
  const q = createQueue(db, hooks);
  const a = q.enqueue({ ownerId, botId: "b1", prompt: "a", source: "schedule" });
  assert.deepEqual(events, [], "enqueue fires nothing");
  q.claimNext(bot("b1"));
  assert.equal(q.claimNext(bot("b1")), null);
  q.finish({ ownerId, id: a.id, outcome: { status: "failed", error: "boom" } });
  q.finish({ ownerId, id: a.id, outcome: { status: "failed", error: "boom" } });
  assert.deepEqual(events, [`start ${a.id} running`, `finish ${a.id} failed boom`]);
});

test("a throwing hook does not undo the saved state", () => {
  const q = createQueue(openDb(dbPath), {
    onFinish: () => {
      throw new Error("report module down");
    },
  });
  const a = q.enqueue({ ownerId, botId: "b1", prompt: "a", source: "schedule" });
  q.claimNext(bot("b1"));
  assert.throws(() => q.finish({ ownerId, id: a.id, outcome: { status: "succeeded" } }), /report module down/);
  assert.equal(q.get(ownerId, a.id)!.status, "succeeded");
});

test("claimNext never starts a job ahead of an older handed-over job, and takes the next one once it is done", () => {
  const q = createQueue(openDb(dbPath));
  const handed = q.enqueue({ ownerId, botId: "b1", prompt: "handed over", source: "handoff", delegatedBy: "boss" });
  q.enqueue({ ownerId, botId: "b1", prompt: "scheduled", source: "schedule" });

  assert.equal(q.claimNext(bot("b1")), null, "the handoff is first in line, and only claim starts it");
  assert.equal(q.claim({ ownerId, id: handed.id })!.id, handed.id);
  q.finish({ ownerId, id: handed.id, outcome: { status: "succeeded", summary: "ok" } });
  assert.equal(q.claimNext(bot("b1"))!.prompt, "scheduled");
});

test("restart mid-run: nothing is lost, the running job goes first again, order holds", () => {
  const db1 = openDb(dbPath);
  const q1 = createQueue(db1);
  const a = q1.enqueue({ ownerId, botId: "b1", prompt: "a", source: "schedule" });
  const b = q1.enqueue({ ownerId, botId: "b1", prompt: "b", source: "schedule" });
  q1.claimNext(bot("b1"));
  db1.close();

  const q2 = createQueue(openDb(dbPath));
  assert.deepEqual(statuses(q2.list(ownerId, "b1")), ["a:running", "b:queued"], "state survived");
  assert.equal(q2.recover(), 1);
  assert.equal(q2.recover(), 0, "recover is idempotent");
  assert.equal(q2.get(ownerId, a.id)!.startedAt, null);

  assert.equal(q2.claimNext(bot("b1"))!.id, a.id, "the interrupted job resumes before the one behind it");
  assert.equal(q2.claimNext(bot("b1")), null);
  q2.finish({ ownerId, id: a.id, outcome: { status: "succeeded" } });
  assert.equal(q2.claimNext(bot("b1"))!.id, b.id);
});

test("a job waiting on an approval goes back in line after a restart, because the run that waited is gone", () => {
  const db1 = openDb(dbPath);
  const q1 = createQueue(db1);
  const a = q1.enqueue({ ownerId, botId: "b1", prompt: "a", source: "schedule" });
  q1.enqueue({ ownerId, botId: "b1", prompt: "b", source: "schedule" });
  q1.claimNext(bot("b1"));
  q1.awaitApproval({ ownerId, id: a.id, approvalId: 3 });
  db1.close();

  const q2 = createQueue(openDb(dbPath));
  assert.equal(q2.recover(), 1);
  assert.equal(q2.claimNext(bot("b1"))!.id, a.id, "it runs again, ahead of the job behind it");
});

test("a process killed mid-job loses nothing: two jobs enqueued, restart, both still run in order", async () => {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "test/fixtures/queue-child.ts", dbPath], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (d: Buffer) => d.toString().startsWith("claimed") && resolve());
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`child exited early with ${code}`)));
  });
  child.removeAllListeners("exit");
  child.kill("SIGKILL");
  await new Promise((r) => child.on("exit", r));

  const q = createQueue(openDb(dbPath));
  assert.deepEqual(statuses(q.list(ownerId, "b1")), ["first:running", "second:queued"]);
  assert.equal(q.recover(), 1);
  const order: string[] = [];
  for (let job = q.claimNext(bot("b1")); job; job = q.claimNext(bot("b1"))) {
    order.push(job.prompt);
    q.finish({ ownerId, id: job.id, outcome: { status: "succeeded" } });
  }
  assert.deepEqual(order, ["first", "second"]);
});

test("the database refuses what the queue never does", () => {
  const db = openDb(dbPath);
  const q = createQueue(db);
  const a = q.enqueue({ ownerId, botId: "b1", prompt: "a", source: "schedule" });
  const b = q.enqueue({ ownerId, botId: "b1", prompt: "b", source: "schedule" });
  q.claimNext(bot("b1"));

  assert.throws(() => q.enqueue({ ownerId, botId: "b1", prompt: "  \n ", source: "schedule" }), /CHECK/, "blank prompt");
  assert.throws(() => q.enqueue({ ownerId: "nobody" as OwnerId, botId: "b1", prompt: "x", source: "schedule" }), /FOREIGN KEY/, "unknown owner");
  assert.throws(
    () => db.prepare("UPDATE jobs SET status = 'running', started_at = 'now' WHERE id = ?").run(b.id),
    /UNIQUE/,
    "second active job for one bot",
  );
  assert.throws(() => db.prepare("UPDATE jobs SET status = 'failed', finished_at = 'now' WHERE id = ?").run(a.id), /CHECK/, "failed without an error");
});

test("one owner cannot see or move another owner's jobs", () => {
  const db = openDb(dbPath);
  db.prepare("INSERT INTO users (id, name) VALUES ('other', 'Other')").run();
  const other = "other" as OwnerId;
  const q = createQueue(db);
  const mine = q.enqueue({ ownerId, botId: "b1", prompt: "mine", source: "schedule" });

  assert.equal(q.get(other, mine.id), null);
  assert.deepEqual(q.list(other, "b1"), []);
  assert.equal(q.claimNext({ ownerId: other, botId: "b1" }), null);
  q.claimNext(bot("b1"));
  assert.equal(q.finish({ ownerId: other, id: mine.id, outcome: { status: "cancelled" } }), null);
  assert.equal(q.get(ownerId, mine.id)!.status, "running");
});
