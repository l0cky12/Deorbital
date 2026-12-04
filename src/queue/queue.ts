import type { DatabaseSync } from "node:sqlite";
import type { RunSource } from "../approvals/approvals.ts";
import type { ConversationId } from "../chat/chat.ts";
import type { OwnerId } from "../db/owner.ts";

/**
 * The job queue. A user gives a bot a job. The job waits until that bot is free, then runs.
 * Everything lives in the `jobs` table, so a job survives a restart and keeps its place in line.
 *
 *   queued -> running <-> awaiting_approval
 *   running | awaiting_approval -> succeeded | failed
 *   queued | running | awaiting_approval -> cancelled
 *
 * - A bot has at most one running or awaiting job. The database enforces it, so `claimNext` returns
 *   null while the bot is busy, and the next job waits.
 * - Jobs for one bot run oldest first. Different bots do not wait for each other.
 * - A machine that is off runs nothing, and its queued jobs stay queued. Call `recover` once at startup.
 * - A job another bot handed over (`delegatedBy`) is claimed by its id with `claim`, because the bot that
 *   handed it over waits for that one job, and `claimNext` never starts a job while one of those is first in
 *   line. The run that waits does not survive a restart, so call `failDelegated` once at startup too.
 *
 * Invariants, each checked after every step of random operation sequences against a plain model in
 * test/queue-approvals-model.test.ts ("the queue and approvals agree with a plain model"):
 *
 * 1. A bot has at most one running or awaiting job (`jobs_one_active_per_bot`, and `claimNext` and `claim`
 *    return null while the bot is busy).
 * 2. Jobs for one bot start oldest first: no job starts while an older one for its bot is still queued.
 * 3. A job reaches exactly one terminal status. It never leaves `succeeded`, `failed` or `cancelled`, and
 *    `onFinish` runs once for it.
 * 4. `error` is set exactly when the status is `failed`.
 * 5. `recover` leaves no job `running` or `awaiting_approval`, and a second call changes nothing. The same
 *    test runs it as part of a simulated restart. test/restart-safety.test.ts kills the real app at each step.
 *
 * Hooks run after the new state is saved, never inside the transaction. If a hook throws, the job has
 * still moved and the error reaches the caller. The report (#14) and alert (#16) modules plug in here:
 *
 *   createQueue(db, {
 *     onFinish: (job) => {
 *       if (job.status === "failed") recordJobFailure(db, { ownerId: job.ownerId, botId: job.botId, jobId: job.id, subjectId: String(job.id), message: job.error! });
 *     },
 *   });
 */
export type JobStatus = "queued" | "running" | "awaiting_approval" | "succeeded" | "failed" | "cancelled";

/** The sources a job can come from. A new one joins by adding its name here. */
const JOB_SOURCES = ["schedule", "wake", "watch", "trigger", "handoff"] as const satisfies readonly RunSource[];
export type JobSource = (typeof JOB_SOURCES)[number];

export type NewJob = { ownerId: OwnerId; botId: string; prompt: string; title?: string; scheduleId?: string } & (
  | { source: Exclude<JobSource, "handoff">; conversationId?: ConversationId }
  | { source: "handoff"; delegatedBy: string; conversationId?: never }
);

export type Job = {
  /** Also the queue order. Report and alert modules key a job by `String(id)`. */
  id: number;
  ownerId: OwnerId;
  botId: string;
  prompt: string;
  status: JobStatus;
  /** Where the job came from. It decides how the job's tool calls are approved. */
  source: JobSource;
  /** The latest approval this job asked for. Null if it never asked. */
  approvalId: number | null;
  /** Set exactly when `status` is `failed`. */
  error: string | null;
  /** The id of the bot that handed this job over, or null for a job that was not handed over. */
  delegatedBy: string | null;
  /** The short result a helper returned. Set only on a delegated job that succeeded. */
  summary: string | null;
  /** The chat the job runs in: set when it was added, or once it has started. Null for handed-over jobs, which run without one. */
  conversationId: ConversationId | null;
  /** The name its chat gets. Null to leave the chat unnamed. */
  title: string | null;
  /** The schedule that added it, by a due run or Run now. Null for any other job. */
  scheduleId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type Outcome = { status: "succeeded"; summary?: string } | { status: "failed"; error: string } | { status: "cancelled" };

export type QueueHooks = {
  /** A job just started running. */
  onStart?: (job: Job) => void;
  /** A job just reached `succeeded`, `failed` or `cancelled`. A job cancelled while queued never started. */
  onFinish?: (job: Job) => void;
};

/** The states a job may be in when it reaches each outcome. */
const FINISHABLE_FROM: Record<Outcome["status"], JobStatus[]> = {
  succeeded: ["running"],
  failed: ["running", "awaiting_approval"],
  cancelled: ["queued", "running", "awaiting_approval"],
};

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

type Row = {
  id: number;
  owner_id: string;
  bot_id: string;
  prompt: string;
  status: JobStatus;
  source: string;
  approval_id: number | null;
  error: string | null;
  delegated_by: string | null;
  summary: string | null;
  conversation_id: string | null;
  title: string | null;
  schedule_id: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export function createQueue(db: DatabaseSync, hooks: QueueHooks = {}) {
  const one = (sql: string, ...params: (string | number | null)[]): Job | null => {
    const row = db.prepare(sql).get(...params) as Row | undefined;
    return row ? toJob(row) : null;
  };

  return {
    /**
     * Add a job to the back of a bot's line. Throws if `prompt` is blank. With `conversationId` the job runs in
     * that chat instead of a new one.
     */
    enqueue(j: NewJob): Job {
      if (j.conversationId && !db.prepare("SELECT 1 FROM conversations WHERE owner_id = ? AND id = ? AND bot_id = ?").get(j.ownerId, j.conversationId, j.botId)) {
        throw new Error("that chat does not belong to this bot");
      }
      return one(
        "INSERT INTO jobs (owner_id, bot_id, prompt, source, delegated_by, title, schedule_id, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
        j.ownerId,
        j.botId,
        j.prompt,
        j.source,
        j.source === "handoff" ? j.delegatedBy : null,
        j.title ?? null,
        j.scheduleId ?? null,
        j.conversationId ?? null,
      )!;
    },

    /**
     * Start one queued handed-over job by its id. Null when it is not a queued handed-over job, its bot is busy, or an
     * older handed-over job for the same bot is still waiting, so handoffs run in the order they were made.
     */
    claim(q: { ownerId: OwnerId; id: number }): Job | null {
      const job = one(
        `UPDATE jobs SET status = 'running', started_at = ${NOW}
         WHERE owner_id = ? AND id = ? AND status = 'queued' AND delegated_by IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM jobs a WHERE a.owner_id = jobs.owner_id AND a.bot_id = jobs.bot_id AND a.status IN ('running', 'awaiting_approval'))
           AND NOT EXISTS (SELECT 1 FROM jobs o WHERE o.owner_id = jobs.owner_id AND o.bot_id = jobs.bot_id AND o.status = 'queued' AND o.delegated_by IS NOT NULL AND o.id < jobs.id)
         RETURNING *`,
        q.ownerId,
        q.id,
      );
      if (job) hooks.onStart?.(job);
      return job;
    },

    /**
     * Start the bot's oldest queued job. Null when nothing is queued, the bot is still busy, or the oldest is a
     * handed-over job: those are left to `claim`, and nothing jumps ahead of them.
     */
    claimNext(q: { ownerId: OwnerId; botId: string }): Job | null {
      const job = one(
        `UPDATE jobs SET status = 'running', started_at = ${NOW}
         WHERE id = (SELECT id FROM jobs WHERE owner_id = ? AND bot_id = ? AND status = 'queued' ORDER BY id LIMIT 1)
           AND delegated_by IS NULL
           AND NOT EXISTS (SELECT 1 FROM jobs WHERE owner_id = ? AND bot_id = ? AND status IN ('running', 'awaiting_approval'))
         RETURNING *`,
        q.ownerId,
        q.botId,
        q.ownerId,
        q.botId,
      );
      if (job) hooks.onStart?.(job);
      return job;
    },

    /** Every bot with a queued job that `claimNext` may start, once the bot is free. */
    waiting(): { ownerId: OwnerId; botId: string }[] {
      const rows = db
        .prepare("SELECT DISTINCT owner_id, bot_id FROM jobs WHERE status = 'queued' AND delegated_by IS NULL")
        .all() as { owner_id: string; bot_id: string }[];
      return rows.map((r) => ({ ownerId: r.owner_id as OwnerId, botId: r.bot_id }));
    },

    /** Record the chat a running job's run goes in. Returns false if the job is not running or already has one. */
    setConversation(q: { ownerId: OwnerId; id: number; conversationId: ConversationId }): boolean {
      return (
        db
          .prepare("UPDATE jobs SET conversation_id = ? WHERE owner_id = ? AND id = ? AND status = 'running' AND conversation_id IS NULL")
          .run(q.conversationId, q.ownerId, q.id).changes === 1
      );
    },

    /** Park a running job on an approval request. The bot stays busy. Returns false if the job is not running. */
    awaitApproval(q: { ownerId: OwnerId; id: number; approvalId: number }): boolean {
      return (
        db
          .prepare(
            "UPDATE jobs SET status = 'awaiting_approval', approval_id = ? WHERE owner_id = ? AND id = ? AND status = 'running'",
          )
          .run(q.approvalId, q.ownerId, q.id).changes === 1
      );
    },

    /** Move a job back to running once its approval is decided. Returns false if it was not awaiting. */
    resume(q: { ownerId: OwnerId; id: number }): boolean {
      return (
        db
          .prepare("UPDATE jobs SET status = 'running' WHERE owner_id = ? AND id = ? AND status = 'awaiting_approval'")
          .run(q.ownerId, q.id).changes === 1
      );
    },

    /** End a job. Null when the job is unknown or cannot reach `outcome` from where it is, so a repeat does nothing. */
    finish(q: { ownerId: OwnerId; id: number; outcome: Outcome }): Job | null {
      const from = FINISHABLE_FROM[q.outcome.status];
      const job = one(
        `UPDATE jobs SET status = ?, error = ?, summary = ?, finished_at = ${NOW}
         WHERE owner_id = ? AND id = ? AND status IN (${from.map(() => "?").join(", ")})
         RETURNING *`,
        q.outcome.status,
        q.outcome.status === "failed" ? q.outcome.error : null,
        q.outcome.status === "succeeded" ? (q.outcome.summary ?? null) : null,
        q.ownerId,
        q.id,
        ...from,
      );
      if (job) hooks.onFinish?.(job);
      return job;
    },

    /**
     * Call once at startup, before claiming. A job still `running` or `awaiting_approval` belongs to a
     * process that died, so it goes back to the line, and its approval request is closed with the rest at
     * startup. It keeps its id, so it is still ahead of everything queued after it.
     * Returns how many jobs were requeued. A second call returns 0.
     */
    recover(): number {
      return Number(
        db.prepare("UPDATE jobs SET status = 'queued', started_at = NULL WHERE status IN ('running', 'awaiting_approval')").run().changes,
      );
    },

    /**
     * Call once at startup. A delegated job belongs to a run that is gone after a restart, so each one still queued, running
     * or awaiting approval fails with `error`. Returns them as they now are, empty on a second call.
     */
    failDelegated(error: string): Job[] {
      const jobs = db
        .prepare(
          `UPDATE jobs SET status = 'failed', error = ?, finished_at = ${NOW}
           WHERE delegated_by IS NOT NULL AND status IN ('queued', 'running', 'awaiting_approval')
           RETURNING *`,
        )
        .all(error) as Row[];
      const failed = jobs.map(toJob);
      for (const job of failed) hooks.onFinish?.(job);
      return failed;
    },

    /** End a job that never started, for a reason it could not run. Null when it is not queued. */
    failUnstarted(q: { ownerId: OwnerId; id: number; error: string }): Job | null {
      const job = one(
        `UPDATE jobs SET status = 'failed', error = ?, finished_at = ${NOW} WHERE owner_id = ? AND id = ? AND status = 'queued' RETURNING *`,
        q.error,
        q.ownerId,
        q.id,
      );
      if (job) hooks.onFinish?.(job);
      return job;
    },

    /** Put a running job back at its place in line, for a run that could not start yet. False if it was not running. */
    requeue(q: { ownerId: OwnerId; id: number }): boolean {
      return (
        db.prepare("UPDATE jobs SET status = 'queued', started_at = NULL WHERE owner_id = ? AND id = ? AND status = 'running'").run(q.ownerId, q.id)
          .changes === 1
      );
    },

    get(ownerId: OwnerId, id: number): Job | null {
      return one("SELECT * FROM jobs WHERE owner_id = ? AND id = ?", ownerId, id);
    },

    /** For each of a bot's schedules with a job not yet finished, the oldest such job, keyed by schedule id. */
    unfinishedBySchedule(ownerId: OwnerId, botId: string): Map<string, Job> {
      const rows = db
        .prepare(
          `SELECT * FROM jobs WHERE owner_id = ? AND bot_id = ? AND schedule_id IS NOT NULL
             AND status IN ('queued', 'running', 'awaiting_approval') ORDER BY id DESC`,
        )
        .all(ownerId, botId) as Row[];
      return new Map(rows.map((r) => [r.schedule_id!, toJob(r)])); // newest first, so the oldest one per schedule is set last and wins
    },

    /**
     * For each of an owner's schedules that has run, its newest job that started and then finished, keyed by schedule id.
     * A job cancelled while it was still queued never ran, so it does not count.
     */
    lastFinishedBySchedule(ownerId: OwnerId): Map<string, Job> {
      const rows = db
        .prepare(
          `SELECT * FROM jobs WHERE id IN (
             SELECT max(id) FROM jobs WHERE owner_id = ? AND schedule_id IS NOT NULL AND started_at IS NOT NULL AND finished_at IS NOT NULL
             GROUP BY schedule_id)`,
        )
        .all(ownerId) as Row[];
      return new Map(rows.map((r) => [r.schedule_id!, toJob(r)]));
    },

    /** One bot's jobs, oldest first. */
    list(ownerId: OwnerId, botId: string): Job[] {
      const rows = db.prepare("SELECT * FROM jobs WHERE owner_id = ? AND bot_id = ? ORDER BY id").all(ownerId, botId) as Row[];
      return rows.map(toJob);
    },
  };
}

export type Queue = ReturnType<typeof createQueue>;

/**
 * A name this build does not know reads as `handoff`, the source that asks for every tool. It never throws:
 * a job is read right after it is claimed, and a throw there would leave it running and its bot busy.
 */
const parseSource = (name: string): JobSource => JOB_SOURCES.find((s) => s === name) ?? "handoff";

function toJob(r: Row): Job {
  return {
    id: r.id,
    ownerId: r.owner_id as OwnerId,
    botId: r.bot_id,
    prompt: r.prompt,
    status: r.status,
    source: parseSource(r.source),
    approvalId: r.approval_id,
    error: r.error,
    delegatedBy: r.delegated_by,
    summary: r.summary,
    conversationId: r.conversation_id as ConversationId | null,
    title: r.title,
    scheduleId: r.schedule_id,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}
