import type { DatabaseSync } from "node:sqlite";
import { listPending } from "../approvals/approvals.ts";
import { listPendingQuestions } from "../approvals/questions.ts";
import type { OwnerId } from "../db/owner.ts";

/**
 * What the owner may want to look at, read straight from the records that already hold the truth, so it
 * cannot drift from them: approvals and questions still waiting, the latest finished jobs, and the latest
 * provider errors, reached caps and watches that turned themselves off.
 *
 * `needs_approval` and `question` are waiting on the owner: they leave the list the moment they are
 * answered or expire. The rest stay as history, and the page decides which it has seen.
 *
 * Each failure shows once. A failed job shows from the jobs table, with its reason, so an alert raised inside a
 * failed job in the list is left out, and so is every `job_failed` alert.
 */
export type NotificationKind = "needs_approval" | "question" | "job_done" | "job_failed" | "provider_error" | "cap_reached" | "watch_off";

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
const RECENT_ALERTS = 20;

type JobRow = {
  id: number;
  bot_id: string;
  prompt: string;
  status: "succeeded" | "failed";
  error: string | null;
  finished_at: string;
  conversation_id: string | null;
};

type AlertRow = { id: number; kind: "provider_error" | "cap_reached" | "watch_off"; bot_id: string; message: string; detail: string | null; created_at: string };

/** The reason as the owner reads it. A provider error names the model, and says when the fallback answered instead. */
function alertText(a: AlertRow): string {
  if (a.kind !== "provider_error") return a.message;
  const detail = a.detail === null ? {} : (JSON.parse(a.detail) as { model?: string; answeredBy?: { model: string } });
  const model = detail.model ? `${detail.model}: ` : "";
  const saved = detail.answeredBy ? ` The fallback model (${detail.answeredBy.model}) answered instead.` : "";
  return `${model}${a.message}${saved}`;
}

export function listNotifications(db: DatabaseSync, q: { ownerId: OwnerId; now?: Date }): Notification[] {
  const jobs = db
    .prepare(
      `SELECT j.id, j.bot_id, j.prompt, j.status, j.error, j.finished_at, c.id AS conversation_id FROM jobs j
       LEFT JOIN conversations c ON c.owner_id = j.owner_id AND c.id = j.conversation_id AND c.archived_at IS NULL
       WHERE j.owner_id = ? AND j.status IN ('succeeded', 'failed') ORDER BY j.finished_at DESC, j.id DESC LIMIT ?`,
    )
    .all(q.ownerId, RECENT_JOBS) as JobRow[];
  // An alert from a failed job is left out only while that job is in the list to show it.
  const shownFailures = jobs.filter((j) => j.status === "failed").map((j) => j.id);
  const alerts = db
    .prepare(
      `SELECT a.id, a.kind, a.bot_id, a.message, a.detail, a.created_at FROM alerts a
       WHERE a.owner_id = ? AND a.kind IN ('provider_error', 'cap_reached', 'watch_off') AND a.bot_id IS NOT NULL
         AND (a.job_id IS NULL OR a.job_id NOT IN (SELECT value FROM json_each(?)))
       ORDER BY a.id DESC LIMIT ?`,
    )
    .all(q.ownerId, JSON.stringify(shownFailures), RECENT_ALERTS) as AlertRow[];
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
    ...alerts.map((a): Notification => ({ key: `alert:${a.id}`, kind: a.kind, botId: a.bot_id, text: alertText(a), at: a.created_at })),
  ];
  return all.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}
