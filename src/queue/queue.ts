import type { DatabaseSync } from "node:sqlite";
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
 *
 * Hooks run after the new state is saved, never inside the transaction. If a hook throws, the job has
 * still moved and the error reaches the caller. The report (#14) and alert (#16) modules plug in here:
 *
 *   createQueue(db, {
 *     onFinish: (job) => {
 *       if (job.status === "failed") recordJobFailure(db, { ownerId: job.ownerId, subjectId: String(job.id), message: job.error! });
 *     },
 *   });
 */
export type JobStatus = "queued" | "running" | "awaiting_approval" | "succeeded" | "failed" | "cancelled";

export type Job = {
  /** Also the queue order. Report and alert modules key a job by `String(id)`. */
  id: number;
  ownerId: OwnerId;
  botId: string;
  prompt: string;
  status: JobStatus;
  /** The latest approval this job asked for. Null if it never asked. */
  approvalId: number | null;
  /** Set exactly when `status` is `failed`. */
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type Outcome = { status: "succeeded" } | { status: "failed"; error: string } | { status: "cancelled" };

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
  approval_id: number | null;
  error: string | null;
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
    /** Add a job to the back of a bot's line. Throws if `prompt` is blank. */
    enqueue(j: { ownerId: OwnerId; botId: string; prompt: string }): Job {
      return one(
        "INSERT INTO jobs (owner_id, bot_id, prompt) VALUES (?, ?, ?) RETURNING *",
        j.ownerId,
        j.botId,
        j.prompt,
      )!;
    },

    /** Start the bot's oldest queued job. Null when nothing is queued or the bot is still busy. */
    claimNext(q: { ownerId: OwnerId; botId: string }): Job | null {
      const job = one(
        `UPDATE jobs SET status = 'running', started_at = ${NOW}
         WHERE id = (SELECT id FROM jobs WHERE owner_id = ? AND bot_id = ? AND status = 'queued' ORDER BY id LIMIT 1)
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
        `UPDATE jobs SET status = ?, error = ?, finished_at = ${NOW}
         WHERE owner_id = ? AND id = ? AND status IN (${from.map(() => "?").join(", ")})
         RETURNING *`,
        q.outcome.status,
        q.outcome.status === "failed" ? q.outcome.error : null,
        q.ownerId,
        q.id,
        ...from,
      );
      if (job) hooks.onFinish?.(job);
      return job;
    },

    /**
     * Call once at startup, before claiming. A job still `running` belongs to a process that died, so it
     * goes back to the line. It keeps its id, so it is still ahead of everything queued after it.
     * `awaiting_approval` jobs stay put: their approval is saved and a person can still answer it.
     * Returns how many jobs were requeued. A second call returns 0.
     */
    recover(): number {
      return Number(db.prepare("UPDATE jobs SET status = 'queued', started_at = NULL WHERE status = 'running'").run().changes);
    },

    get(ownerId: OwnerId, id: number): Job | null {
      return one("SELECT * FROM jobs WHERE owner_id = ? AND id = ?", ownerId, id);
    },

    /** One bot's jobs, oldest first. */
    list(ownerId: OwnerId, botId: string): Job[] {
      const rows = db.prepare("SELECT * FROM jobs WHERE owner_id = ? AND bot_id = ? ORDER BY id").all(ownerId, botId) as Row[];
      return rows.map(toJob);
    },
  };
}

export type Queue = ReturnType<typeof createQueue>;

function toJob(r: Row): Job {
  return {
    id: r.id,
    ownerId: r.owner_id as OwnerId,
    botId: r.bot_id,
    prompt: r.prompt,
    status: r.status,
    approvalId: r.approval_id,
    error: r.error,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}
