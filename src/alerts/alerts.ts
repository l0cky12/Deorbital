import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";

/**
 * In-app failure alerts. The web UI reads exactly four things, all scoped to one owner:
 *
 * - `countUnread`  the badge number.
 * - `listAlerts`   the alert list, newest first. Page with `before`. Pass `unread: true` for the inbox view.
 * - `markRead` / `markAllRead`  clear one alert, or all of them.
 * - `Alert.kind` + `Alert.subjectId`  where an alert links to: the job page, the provider page, or the bot.
 *
 * Producers call `recordJobFailure` or `recordProviderError` once per failure. `message` and `detail`
 * are shown to the owner as written, so never put credentials in them.
 */
export type AlertKind = "job_failed" | "provider_error" | "cap_reached";

export type Alert = {
  id: number;
  ownerId: OwnerId;
  kind: AlertKind;
  /** The failing job's id for `job_failed`, the provider's id for `provider_error`, the bot's id for `cap_reached`. */
  subjectId: string;
  message: string;
  detail: unknown;
  createdAt: string;
  /** Null until the owner reads it. */
  readAt: string | null;
};

type Failure = { ownerId: OwnerId; subjectId: string; message: string; detail?: unknown };

type Row = {
  id: number;
  owner_id: string;
  kind: AlertKind;
  subject_id: string;
  message: string;
  detail: string | null;
  created_at: string;
  read_at: string | null;
};

/** Record that a job failed. Returns the new alert's id. */
export function recordJobFailure(db: DatabaseSync, f: Failure): number {
  return insert(db, "job_failed", f);
}

/** Record that a provider call errored. Returns the new alert's id. */
export function recordProviderError(db: DatabaseSync, f: Failure): number {
  return insert(db, "provider_error", f);
}

/** Record that a bot reached its daily spend cap and was stopped. Returns the new alert's id. */
export function recordCapReached(db: DatabaseSync, f: Failure): number {
  return insert(db, "cap_reached", f);
}

/** One owner's alerts, newest first. Page by passing the last id you saw as `before`. */
export function listAlerts(
  db: DatabaseSync,
  q: { ownerId: OwnerId; unread?: boolean; before?: number; limit?: number },
): Alert[] {
  const rows = db
    .prepare(
      `SELECT * FROM alerts
       WHERE owner_id = ?
         AND (? = 0 OR read_at IS NULL)
         AND (? IS NULL OR id < ?)
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(q.ownerId, q.unread ? 1 : 0, q.before ?? null, q.before ?? null, q.limit ?? 100) as Row[];
  return rows.map(toAlert);
}

export function countUnread(db: DatabaseSync, ownerId: OwnerId): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM alerts WHERE owner_id = ? AND read_at IS NULL")
    .get(ownerId) as { n: number };
  return row.n;
}

/** Mark one alert read. Returns false if it was already read or is not this owner's. */
export function markRead(db: DatabaseSync, ownerId: OwnerId, id: number): boolean {
  const result = db
    .prepare(
      `UPDATE alerts SET read_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE owner_id = ? AND id = ? AND read_at IS NULL`,
    )
    .run(ownerId, id);
  return result.changes > 0;
}

/** Mark every unread alert read. Returns how many changed. */
export function markAllRead(db: DatabaseSync, ownerId: OwnerId): number {
  const result = db
    .prepare(
      `UPDATE alerts SET read_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE owner_id = ? AND read_at IS NULL`,
    )
    .run(ownerId);
  return Number(result.changes);
}

function insert(db: DatabaseSync, kind: AlertKind, f: Failure): number {
  const detail = f.detail === undefined ? null : JSON.stringify(f.detail);
  const result = db
    .prepare("INSERT INTO alerts (owner_id, kind, subject_id, message, detail) VALUES (?, ?, ?, ?, ?)")
    .run(f.ownerId, kind, f.subjectId, f.message, detail);
  return Number(result.lastInsertRowid);
}

function toAlert(r: Row): Alert {
  return {
    id: r.id,
    ownerId: r.owner_id as OwnerId,
    kind: r.kind,
    subjectId: r.subject_id,
    message: r.message,
    detail: r.detail === null ? null : JSON.parse(r.detail),
    createdAt: r.created_at,
    readAt: r.read_at,
  };
}
