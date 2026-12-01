import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity, recordAction, recordApproval } from "../src/activity/log.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-activity-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const ownerId = LOCAL_OWNER;

test("a bot's actions and approval decisions come back newest first, with their detail", () => {
  const db = openDb(join(tmp, "app.db"));
  recordAction(db, { ownerId, botId: "b1", action: "draft_email", detail: { to: "team", n: 2 } });
  recordApproval(db, { ownerId, botId: "b1", action: "send_email", decision: "denied" });
  recordApproval(db, { ownerId, botId: "b1", action: "send_email", decision: "approved", detail: { by: "me" } });

  const log = listActivity(db, { ownerId, botId: "b1" });
  assert.deepEqual(
    log.map((e) => [e.kind, e.action, e.kind === "approval" ? e.decision : undefined]),
    [
      ["approval", "send_email", "approved"],
      ["approval", "send_email", "denied"],
      ["action", "draft_email", undefined],
    ],
  );
  assert.deepEqual(log[0]?.detail, { by: "me" });
  assert.deepEqual(log[2]?.detail, { to: "team", n: 2 });
  assert.equal(log[1]?.detail, null);
  assert.match(log[0]?.createdAt ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
});

test("the log survives closing and reopening the database", () => {
  const path = join(tmp, "app.db");
  const first = openDb(path);
  recordAction(first, { ownerId, botId: "b1", action: "post_update" });
  first.close();

  const second = openDb(path);
  assert.deepEqual(listActivity(second, { ownerId, botId: "b1" }).map((e) => e.action), ["post_update"]);
});

test("one bot's log never shows another bot's or another owner's entries", () => {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT INTO users (id, name) VALUES ('bob', 'Bob')").run();
  const bob = "bob" as OwnerId;
  recordAction(db, { ownerId, botId: "b1", action: "mine" });
  recordAction(db, { ownerId, botId: "b2", action: "other bot" });
  recordAction(db, { ownerId: bob, botId: "b1", action: "other owner, same bot id" });

  assert.deepEqual(listActivity(db, { ownerId, botId: "b1" }).map((e) => e.action), ["mine"]);
  assert.deepEqual(listActivity(db, { ownerId: bob, botId: "b1" }).map((e) => e.action), [
    "other owner, same bot id",
  ]);
});

test("filtering by kind and paging with before and limit", () => {
  const db = openDb(join(tmp, "app.db"));
  for (let i = 0; i < 5; i++) recordAction(db, { ownerId, botId: "b1", action: `a${i}` });
  recordApproval(db, { ownerId, botId: "b1", action: "a4", decision: "approved" });

  assert.equal(listActivity(db, { ownerId, botId: "b1", kind: "approval" }).length, 1);
  assert.equal(listActivity(db, { ownerId, botId: "b1", kind: "action" }).length, 5);

  const page1 = listActivity(db, { ownerId, botId: "b1", limit: 3 });
  assert.deepEqual(page1.map((e) => e.action), ["a4", "a4", "a3"]);
  const page2 = listActivity(db, { ownerId, botId: "b1", limit: 3, before: page1[2]?.id });
  assert.deepEqual(page2.map((e) => e.action), ["a2", "a1", "a0"]);
});

test("the database refuses rows that break the log's rules", () => {
  const db = openDb(join(tmp, "app.db"));
  const raw = (kind: string, decision: string | null, owner: string = LOCAL_OWNER, detail: string | null = null) =>
    db
      .prepare("INSERT INTO activity_log (owner_id, bot_id, kind, action, decision, detail) VALUES (?, 'b1', ?, 'x', ?, ?)")
      .run(owner, kind, decision, detail);

  assert.throws(() => raw("approval", null), /CHECK/);
  assert.throws(() => raw("action", "approved"), /CHECK/);
  assert.throws(() => raw("approval", "maybe"), /CHECK/);
  assert.throws(() => raw("mystery", null), /CHECK/);
  assert.throws(() => raw("action", null, "nobody"), /FOREIGN KEY/);
  assert.throws(() => raw("action", null, LOCAL_OWNER, "{not json"), /CHECK/);
  assert.equal(listActivity(db, { ownerId, botId: "b1" }).length, 0);
});
