import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { DEFAULT_APPROVAL_TTL_MS } from "./approvals.ts";

export type QuestionStatus = "pending" | "answered" | "timed_out" | "cancelled";

type Subject = { ownerId: OwnerId; botId: string };

export type Question = Subject & {
  id: number;
  question: string;
  /** The answers a person may pick. An answer is always exactly one of these. */
  options: string[];
  status: QuestionStatus;
  /** Set exactly when `status` is `answered`. */
  answer: string | null;
  /** The instructions this question proposes to save for the bot when it is answered with the save option, or null for an ordinary question. */
  draft: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
};

type Row = {
  id: number;
  owner_id: string;
  bot_id: string;
  question: string;
  options: string;
  status: QuestionStatus;
  answer: string | null;
  draft: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
};

export type AnswerResult = { ok: true } | { ok: false; reason: "not_found" | "not_an_option" | "closed"; status?: QuestionStatus };

/** A bot asks. The run must then wait for `getQuestion` to say `answered`. Returns the new question's id. */
export function askQuestion(
  db: DatabaseSync,
  req: Subject & { question: string; options: string[]; draft?: string; ttlMs?: number; now?: Date },
): number {
  const ttl = req.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  if (!Number.isFinite(ttl) || ttl <= 0) throw new RangeError(`ttlMs must be a positive number, got ${ttl}`);
  const now = req.now ?? new Date();
  const result = db
    .prepare("INSERT INTO questions (owner_id, bot_id, question, options, draft, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(req.ownerId, req.botId, req.question, JSON.stringify(req.options), req.draft ?? null, now.toISOString(), new Date(now.getTime() + ttl).toISOString());
  return Number(result.lastInsertRowid);
}

/**
 * Record a person's answer. It applies only while the question is still pending, still inside its deadline
 * and the answer is one of its options. The check and the write are one statement, so two answers cannot both win.
 */
export function answerQuestion(
  db: DatabaseSync,
  q: { ownerId: OwnerId; id: number; answer: string; now?: Date },
): AnswerResult {
  const now = (q.now ?? new Date()).toISOString();
  expireDue(db, q.ownerId, now);
  const result = db
    .prepare(
      `UPDATE questions SET status = 'answered', answer = ?, decided_at = ?
       WHERE owner_id = ? AND id = ? AND status = 'pending'
         AND EXISTS (SELECT 1 FROM json_each(questions.options) WHERE value = ?)`,
    )
    .run(q.answer, now, q.ownerId, q.id, q.answer);
  if (result.changes === 1) return { ok: true };
  const current = getQuestion(db, { ownerId: q.ownerId, id: q.id, now: q.now });
  if (!current) return { ok: false, reason: "not_found" };
  if (current.status !== "pending") return { ok: false, reason: "closed", status: current.status };
  return { ok: false, reason: "not_an_option" };
}

/** The run stopped waiting (the browser left, the turn was aborted). Later answers are refused. */
export function cancelQuestion(db: DatabaseSync, q: { ownerId: OwnerId; id: number; now?: Date }): void {
  db.prepare("UPDATE questions SET status = 'cancelled', decided_at = ? WHERE owner_id = ? AND id = ? AND status = 'pending'").run(
    (q.now ?? new Date()).toISOString(),
    q.ownerId,
    q.id,
  );
}

/** Withdraw the confirmations of this bot that still wait: the owner kept talking, so a draft they did not answer is out of date. */
export function cancelPendingDrafts(db: DatabaseSync, q: { ownerId: OwnerId; botId: string; now?: Date }): void {
  db.prepare("UPDATE questions SET status = 'cancelled', decided_at = ? WHERE owner_id = ? AND bot_id = ? AND status = 'pending' AND draft IS NOT NULL").run(
    (q.now ?? new Date()).toISOString(),
    q.ownerId,
    q.botId,
  );
}

/** Cancel every pending question of every owner. No run survives a restart, so none of them is still waiting. */
export function cancelAllPending(db: DatabaseSync, now: Date = new Date()): number {
  const result = db.prepare("UPDATE questions SET status = 'cancelled', decided_at = ? WHERE status = 'pending'").run(now.toISOString());
  return Number(result.changes);
}

/** Read one question. One whose deadline has passed reads as `timed_out`. */
export function getQuestion(db: DatabaseSync, q: { ownerId: OwnerId; id: number; now?: Date }): Question | undefined {
  expireDue(db, q.ownerId, (q.now ?? new Date()).toISOString());
  const row = db.prepare("SELECT * FROM questions WHERE owner_id = ? AND id = ?").get(q.ownerId, q.id) as Row | undefined;
  return row && toQuestion(row);
}

/** Questions still waiting for an answer, oldest first. */
export function listPendingQuestions(db: DatabaseSync, q: { ownerId: OwnerId; now?: Date }): Question[] {
  expireDue(db, q.ownerId, (q.now ?? new Date()).toISOString());
  const rows = db.prepare("SELECT * FROM questions WHERE owner_id = ? AND status = 'pending' ORDER BY id").all(q.ownerId) as Row[];
  return rows.map(toQuestion);
}

/** Time out every question whose deadline has passed. Rerunning it changes nothing. */
function expireDue(db: DatabaseSync, ownerId: OwnerId, now: string): void {
  db.prepare(
    `UPDATE questions SET status = 'timed_out', decided_at = expires_at
     WHERE owner_id = ? AND status = 'pending' AND expires_at <= ?`,
  ).run(ownerId, now);
}

function toQuestion(r: Row): Question {
  return {
    id: r.id,
    ownerId: r.owner_id as OwnerId,
    botId: r.bot_id,
    question: r.question,
    options: JSON.parse(r.options) as string[],
    status: r.status,
    answer: r.answer,
    draft: r.draft,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    decidedAt: r.decided_at,
  };
}
