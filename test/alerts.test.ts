import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  countUnread,
  listAlerts,
  markAllRead,
  markRead,
  recordJobFailure,
  recordProviderError,
} from "../src/alerts/alerts.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-alerts-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const ownerId = LOCAL_OWNER;

test("job failures and provider errors come back newest first, unread, with their detail", () => {
  const db = openDb(join(tmp, "app.db"));
  recordJobFailure(db, { ownerId, subjectId: "job-1", message: "timed out", detail: { attempt: 3 } });
  recordProviderError(db, { ownerId, subjectId: "openai", message: "429 rate limited" });

  const alerts = listAlerts(db, { ownerId });
  assert.deepEqual(
    alerts.map((a) => [a.kind, a.subjectId, a.message, a.readAt]),
    [
      ["provider_error", "openai", "429 rate limited", null],
      ["job_failed", "job-1", "timed out", null],
    ],
  );
  assert.equal(alerts[0]?.detail, null);
  assert.deepEqual(alerts[1]?.detail, { attempt: 3 });
  assert.equal(alerts[1]?.ownerId, ownerId);
  assert.match(alerts[0]?.createdAt ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
});

test("alerts and their read state survive closing and reopening the database", () => {
  const path = join(tmp, "app.db");
  const first = openDb(path);
  const id = recordJobFailure(first, { ownerId, subjectId: "job-1", message: "boom" });
  recordProviderError(first, { ownerId, subjectId: "openai", message: "down" });
  markRead(first, ownerId, id);
  first.close();

  const second = openDb(path);
  assert.equal(countUnread(second, ownerId), 1);
  assert.deepEqual(listAlerts(second, { ownerId, unread: true }).map((a) => a.subjectId), ["openai"]);
  assert.equal(listAlerts(second, { ownerId }).length, 2);
});

test("the unread badge follows markRead and markAllRead, and marking twice changes nothing", () => {
  const db = openDb(join(tmp, "app.db"));
  const a = recordJobFailure(db, { ownerId, subjectId: "job-1", message: "a" });
  recordJobFailure(db, { ownerId, subjectId: "job-2", message: "b" });
  recordProviderError(db, { ownerId, subjectId: "openai", message: "c" });
  assert.equal(countUnread(db, ownerId), 3);

  assert.equal(markRead(db, ownerId, a), true);
  const firstReadAt = listAlerts(db, { ownerId }).find((x) => x.id === a)?.readAt;
  assert.ok(firstReadAt);
  assert.equal(markRead(db, ownerId, a), false);
  assert.equal(listAlerts(db, { ownerId }).find((x) => x.id === a)?.readAt, firstReadAt);
  assert.equal(countUnread(db, ownerId), 2);

  assert.equal(markAllRead(db, ownerId), 2);
  assert.equal(markAllRead(db, ownerId), 0);
  assert.equal(countUnread(db, ownerId), 0);
  assert.deepEqual(listAlerts(db, { ownerId, unread: true }), []);
  assert.equal(listAlerts(db, { ownerId }).length, 3);
});

test("one owner never sees or clears another owner's alerts", () => {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT INTO users (id, name) VALUES ('bob', 'Bob')").run();
  const bob = "bob" as OwnerId;
  recordJobFailure(db, { ownerId, subjectId: "job-1", message: "mine" });
  const theirs = recordJobFailure(db, { ownerId: bob, subjectId: "job-1", message: "bob's" });

  assert.deepEqual(listAlerts(db, { ownerId }).map((a) => a.message), ["mine"]);
  assert.deepEqual(listAlerts(db, { ownerId: bob }).map((a) => a.message), ["bob's"]);
  assert.equal(countUnread(db, bob), 1);

  assert.equal(markRead(db, ownerId, theirs), false);
  assert.equal(markAllRead(db, ownerId), 1);
  assert.equal(countUnread(db, ownerId), 0);
  assert.equal(countUnread(db, bob), 1);
});

test("paging with before and limit", () => {
  const db = openDb(join(tmp, "app.db"));
  for (let i = 0; i < 5; i++) recordJobFailure(db, { ownerId, subjectId: `job-${i}`, message: `m${i}` });

  const page1 = listAlerts(db, { ownerId, limit: 3 });
  assert.deepEqual(page1.map((a) => a.message), ["m4", "m3", "m2"]);
  const page2 = listAlerts(db, { ownerId, limit: 3, before: page1[2]?.id });
  assert.deepEqual(page2.map((a) => a.message), ["m1", "m0"]);
});

test("the database refuses rows that break the alerts' rules", () => {
  const db = openDb(join(tmp, "app.db"));
  const raw = (kind: string, owner: string = LOCAL_OWNER, detail: string | null = null) =>
    db
      .prepare("INSERT INTO alerts (owner_id, kind, subject_id, message, detail) VALUES (?, ?, 's', 'm', ?)")
      .run(owner, kind, detail);

  assert.throws(() => raw("mystery"), /CHECK/);
  assert.throws(() => raw("job_failed", "nobody"), /FOREIGN KEY/);
  assert.throws(() => raw("job_failed", LOCAL_OWNER, "{not json"), /CHECK/);
  assert.equal(listAlerts(db, { ownerId }).length, 0);
});
