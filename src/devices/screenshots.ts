import type { DatabaseSync } from "node:sqlite";
import { inTransaction } from "../db/transaction.ts";
import type { OwnerId } from "../db/owner.ts";
import { openBytes, seal } from "../vault/crypto.ts";
import type { Screenshot } from "./actions.ts";

export type StoredScreenshot = { mime: Screenshot["mime"]; width: number; height: number; data: Buffer };

/** How long screenshots are kept unless `DEORBITAL_SCREENSHOT_DAYS` says otherwise. */
export const DEFAULT_SCREENSHOT_DAYS = 7;

const sealedFor = (owner: OwnerId, id: number): string => `${owner}:screenshot:${id}`;

/** Keep a screenshot a laptop sent after an action, sealed with the vault key. Returns its id. */
export function saveScreenshot(db: DatabaseSync, key: Buffer, r: { ownerId: OwnerId; botId: string; screenshot: Screenshot }): number {
  const { mime, width, height, data } = r.screenshot;
  return inTransaction(db, () => {
    const id = Number(
      db.prepare("INSERT INTO computer_screenshots (owner_id, bot_id, mime, width, height, data) VALUES (?, ?, ?, ?, ?, x'')").run(r.ownerId, r.botId, mime, width, height).lastInsertRowid,
    );
    db.prepare("UPDATE computer_screenshots SET data = ? WHERE id = ?").run(seal(key, sealedFor(r.ownerId, id), Buffer.from(data, "base64")), id);
    return id;
  });
}

/** One of the owner's screenshots, or undefined once it is deleted. */
export function getScreenshot(db: DatabaseSync, key: Buffer, ownerId: OwnerId, id: number): StoredScreenshot | undefined {
  const row = db.prepare("SELECT mime, width, height, data FROM computer_screenshots WHERE owner_id = ? AND id = ?").get(ownerId, id) as
    | { mime: Screenshot["mime"]; width: number; height: number; data: Uint8Array }
    | undefined;
  return row && { mime: row.mime, width: row.width, height: row.height, data: openBytes(key, sealedFor(ownerId, id), row.data) };
}

/** Which of these ids are still stored for the owner. */
export function storedScreenshots(db: DatabaseSync, ownerId: OwnerId, ids: readonly number[]): Set<number> {
  if (ids.length === 0) return new Set();
  const rows = db.prepare(`SELECT id FROM computer_screenshots WHERE owner_id = ? AND id IN (${ids.map(() => "?").join(", ")})`).all(ownerId, ...ids) as { id: number }[];
  return new Set(rows.map((r) => r.id));
}

/** Delete every screenshot older than `days` days. Returns how many went. */
export function deleteOldScreenshots(db: DatabaseSync, days: number, now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  return Number(db.prepare("DELETE FROM computer_screenshots WHERE created_at < ?").run(cutoff).changes);
}

/** Deletes old screenshots now and then every `everyMs`. Returns a function that stops it. */
export function startScreenshotSweep(db: DatabaseSync, opts: { days: number; everyMs?: number; onError?: (err: Error) => void }): () => void {
  const sweep = (): void => {
    try {
      deleteOldScreenshots(db, opts.days);
    } catch (err) {
      opts.onError?.(err as Error);
    }
  };
  sweep();
  const timer = setInterval(sweep, opts.everyMs ?? 3_600_000);
  timer.unref();
  return () => clearInterval(timer);
}
