import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";

/**
 * Failure alerts. Producers call one `record*` function per failure. The chat page's bell reads them through
 * `listNotifications` (src/notifications/notifications.ts), which keeps the only read state: the time the owner
 * last opened it, stored in the browser.
 *
 * `message` and `detail` are shown to the owner as written, so never put credentials in them.
 */
export type AlertKind = "job_failed" | "provider_error" | "cap_reached" | "watch_off";

export type Failure = {
  ownerId: OwnerId;
  /** The bot that was running. The bell names it. */
  botId: string;
  /** The queued job the failure happened in, if a job was running. A job that failed shows from the jobs table. */
  jobId?: number;
  /** The failing job's id for `job_failed`, the provider's id for `provider_error`, the bot's id for `cap_reached`, the watch's id for `watch_off`. */
  subjectId: string;
  message: string;
  detail?: unknown;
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

/** Record that a watch turned itself off after repeated failed checks. Returns the new alert's id. */
export function recordWatchOff(db: DatabaseSync, f: Failure): number {
  return insert(db, "watch_off", f);
}

function insert(db: DatabaseSync, kind: AlertKind, f: Failure): number {
  const detail = f.detail === undefined ? null : JSON.stringify(f.detail);
  const result = db
    .prepare("INSERT INTO alerts (owner_id, kind, bot_id, job_id, subject_id, message, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(f.ownerId, kind, f.botId, f.jobId ?? null, f.subjectId, f.message, detail);
  return Number(result.lastInsertRowid);
}
