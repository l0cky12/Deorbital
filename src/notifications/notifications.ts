import type { DatabaseSync } from "node:sqlite";
import { listPending } from "../approvals/approvals.ts";
import { listPendingQuestions } from "../approvals/questions.ts";
import type { OwnerId } from "../db/owner.ts";

/**
 * What the owner may want to look at, read straight from the records that already hold the truth, so it
 * cannot drift from them: approvals and questions still waiting, and the latest finished jobs.
 *
 * `needs_approval` and `question` are waiting on the owner: they leave the list the moment they are
 * answered or expire. `job_done` and `job_failed` stay as history, and the page decides which it has seen.
 */
export type NotificationKind = "needs_approval" | "question" | "job_done" | "job_failed";

export type Notification = {
  /** Unique across kinds, stable between reads. */
  key: string;
  kind: NotificationKind;
  botId: string;
  /** Shown to the owner as written. Bot- and user-written text, so render it as text. */
  text: string;
  /** When it happened: when the request was made, or when the job finished. */
  at: string;
};

const RECENT_JOBS = 20;

type JobRow = { id: number; bot_id: string; prompt: string; status: "succeeded" | "failed"; error: string | null; finished_at: string };

export function listNotifications(db: DatabaseSync, q: { ownerId: OwnerId; now?: Date }): Notification[] {
  const jobs = db
    .prepare(
      `SELECT id, bot_id, prompt, status, error, finished_at FROM jobs
       WHERE owner_id = ? AND status IN ('succeeded', 'failed') ORDER BY finished_at DESC, id DESC LIMIT ?`,
    )
    .all(q.ownerId, RECENT_JOBS) as JobRow[];
  const all: Notification[] = [
    ...listPending(db, q).map((a): Notification => ({ key: `approval:${a.id}`, kind: "needs_approval", botId: a.botId, text: a.summary, at: a.createdAt })),
    ...listPendingQuestions(db, q).map((x): Notification => ({ key: `question:${x.id}`, kind: "question", botId: x.botId, text: x.question, at: x.createdAt })),
    ...jobs.map(
      (j): Notification => ({
        key: `job:${j.id}`,
        kind: j.status === "failed" ? "job_failed" : "job_done",
        botId: j.bot_id,
        text: j.status === "failed" ? `${j.prompt.slice(0, 80)}: ${j.error}` : j.prompt.slice(0, 120),
        at: j.finished_at,
      }),
    ),
  ];
  return all.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}
