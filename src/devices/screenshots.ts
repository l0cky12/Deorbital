import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import type { Screenshot } from "./actions.ts";

export type StoredScreenshot = { mime: Screenshot["mime"]; width: number; height: number; data: Buffer };

/** Keep a screenshot a laptop sent after an action. Returns its id. */
export function saveScreenshot(db: DatabaseSync, r: { ownerId: OwnerId; botId: string; screenshot: Screenshot }): number {
  const { mime, width, height, data } = r.screenshot;
  const result = db
    .prepare("INSERT INTO computer_screenshots (owner_id, bot_id, mime, width, height, data) VALUES (?, ?, ?, ?, ?, ?)")
    .run(r.ownerId, r.botId, mime, width, height, Buffer.from(data, "base64"));
  return Number(result.lastInsertRowid);
}

/** One of the owner's screenshots, or undefined. */
export function getScreenshot(db: DatabaseSync, ownerId: OwnerId, id: number): StoredScreenshot | undefined {
  const row = db.prepare("SELECT mime, width, height, data FROM computer_screenshots WHERE owner_id = ? AND id = ?").get(ownerId, id) as
    | { mime: Screenshot["mime"]; width: number; height: number; data: Uint8Array }
    | undefined;
  return row && { mime: row.mime, width: row.width, height: row.height, data: Buffer.from(row.data) };
}
