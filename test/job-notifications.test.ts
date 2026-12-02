import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { listNotifications } from "../src/notifications/notifications.ts";

let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), "deorbital-job-notes-"))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function finishedJob(db: ReturnType<typeof openDb>, chat: string, archived: boolean): void {
  db.prepare("INSERT INTO conversations (id, owner_id, bot_id, archived_at) VALUES (?, ?, 'b1', ?)").run(chat, LOCAL_OWNER, archived ? "2026-01-01T00:00:00.000Z" : null);
  db.prepare(
    "INSERT INTO jobs (owner_id, bot_id, prompt, status, started_at, finished_at, conversation_id) VALUES (?, 'b1', ?, 'succeeded', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', ?)",
  ).run(LOCAL_OWNER, `job in ${chat}`, chat);
}

test("a finished job links to its chat, but not once the chat is archived or deleted", () => {
  const db = openDb(join(tmp, "app.db"));
  db.exec("PRAGMA foreign_keys = OFF"); // the rows under test are jobs and chats, not bots
  finishedJob(db, "live", false);
  finishedJob(db, "archived", true);
  finishedJob(db, "deleted", false);
  db.prepare("DELETE FROM conversations WHERE id = 'deleted'").run();
  const linked = Object.fromEntries(listNotifications(db, { ownerId: LOCAL_OWNER }).map((n) => [n.text, n.conversationId ?? null]));
  assert.deepEqual(linked, { "job in live": "live", "job in archived": null, "job in deleted": null });
  db.close();
});
