import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";

export type Decision = "approved" | "denied";

/** How a tool call ended. The toolbox writes one of these as `outcome` in an action's detail. `refused`: outside the bot's allowed apps, or otherwise refused by the laptop or the tool before anyone was asked. */
export const OUTCOMES = ["ran", "failed", "blocked", "denied", "timed_out", "refused"] as const;
export type Outcome = (typeof OUTCOMES)[number];

type Entry = {
  id: number;
  ownerId: OwnerId;
  botId: string;
  /** What the bot did, or what the approval was about, e.g. "send_email". */
  action: string;
  detail: unknown;
  createdAt: string;
};

export type ActivityEntry =
  | (Entry & { kind: "action" })
  | (Entry & { kind: "approval"; decision: Decision });

type Row = {
  id: number;
  owner_id: string;
  bot_id: string;
  kind: "action" | "approval";
  action: string;
  decision: Decision | null;
  detail: string | null;
  created_at: string;
};

type OwnerTarget = { ownerId: OwnerId; action: string; detail?: unknown };
type Target = OwnerTarget & { botId: string };

/** Record that a bot took an action. Returns the new entry's id. */
export function recordAction(db: DatabaseSync, e: Target): number {
  return insert(db, e, "action", null);
}

/** Record something the owner did outside any bot, such as pairing a laptop. It never shows in a bot's activity. */
export function recordOwnerAction(db: DatabaseSync, e: OwnerTarget): number {
  return insert(db, { ...e, botId: null }, "action", null);
}

/** Record the decision on an approval request for `action`. Returns the new entry's id. */
export function recordApproval(db: DatabaseSync, e: Target & { decision: Decision }): number {
  return insert(db, e, "approval", e.decision);
}

/**
 * One bot's activity, newest first. Page by passing the last id you saw as `before`.
 */
export function listActivity(
  db: DatabaseSync,
  q: { ownerId: OwnerId; botId: string; kind?: ActivityEntry["kind"]; before?: number; limit?: number },
): ActivityEntry[] {
  const rows = db
    .prepare(
      `SELECT * FROM activity_log
       WHERE owner_id = ? AND bot_id = ?
         AND (? IS NULL OR kind = ?)
         AND (? IS NULL OR id < ?)
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(
      q.ownerId,
      q.botId,
      q.kind ?? null,
      q.kind ?? null,
      q.before ?? null,
      q.before ?? null,
      q.limit ?? 100,
    ) as Row[];
  return rows.map(toEntry);
}

function insert(db: DatabaseSync, e: OwnerTarget & { botId: string | null }, kind: Row["kind"], decision: Decision | null): number {
  const detail = e.detail === undefined ? null : JSON.stringify(e.detail);
  const result = db
    .prepare(
      "INSERT INTO activity_log (owner_id, bot_id, kind, action, decision, detail) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(e.ownerId, e.botId, kind, e.action, decision, detail);
  return Number(result.lastInsertRowid);
}

function toEntry(r: Row): ActivityEntry {
  const base = {
    id: r.id,
    ownerId: r.owner_id as OwnerId,
    botId: r.bot_id,
    action: r.action,
    detail: r.detail === null ? null : JSON.parse(r.detail),
    createdAt: r.created_at,
  };
  return r.kind === "approval"
    ? { ...base, kind: "approval", decision: r.decision as Decision }
    : { ...base, kind: "action" };
}
