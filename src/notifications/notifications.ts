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
  /** For a job: the chat it ran in, where its result is. Absent when it had none, or the owner deleted or archived it. */
  conversationId?: string;
};

const RECENT_JOBS = 20;

type JobRow = {
  id: number;
  bot_id: string;
  prompt: string;
  status: "succeeded" | "failed";
  error: string | null;
  finished_at: string;
  conversation_id: string | null;
};

export function listNotifications(db: DatabaseSync, q: { ownerId: OwnerId; now?: Date }): Notification[] {
  const jobs = db
    .prepare(
      `SELECT j.id, j.bot_id, j.prompt, j.status, j.error, j.finished_at, c.id AS conversation_id FROM jobs j
       LEFT JOIN conversations c ON c.owner_id = j.owner_id AND c.id = j.conversation_id AND c.archived_at IS NULL
       WHERE j.owner_id = ? AND j.status IN ('succeeded', 'failed') ORDER BY j.finished_at DESC, j.id DESC LIMIT ?`,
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
        ...(j.conversation_id === null ? {} : { conversationId: j.conversation_id }),
      }),
    ),
  ];
  return all.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}
