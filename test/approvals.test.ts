import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  checkTool,
  expireAllPending,
  getApproval,
  listPending,
  resolveApproval,
  setRule,
  type Verdict,
} from "../src/approvals/approvals.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-approvals-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const ownerId = LOCAL_OWNER;
const T0 = new Date("2026-01-01T12:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const MINUTE = 60_000;

function pendingId(v: Verdict): number {
  assert.equal(v.outcome, "pending");
  return v.outcome === "pending" ? v.approvalId : -1;
}

test("allow: an allow rule runs the tool without asking, and a local tool needs no rule", () => {
  const db = openDb(join(tmp, "app.db"));
  setRule(db, { ownerId, botId: "b1", tool: "send_email", rule: "allow" });

  const asked = { ownerId, botId: "b1", summary: "email the team", now: T0 };
  assert.deepEqual(checkTool(db, { ...asked, tool: "send_email", risk: "internet" }), { outcome: "allow" });
  assert.deepEqual(checkTool(db, { ...asked, tool: "read_file", risk: "local" }), { outcome: "allow" });
  assert.deepEqual(listPending(db, { ownerId, now: T0 }), []);
});

test("block: a block rule refuses the tool and asks nobody", () => {
  const db = openDb(join(tmp, "app.db"));
  setRule(db, { ownerId, botId: "b1", tool: "read_file", rule: "block" });

  const verdict = checkTool(db, { ownerId, botId: "b1", tool: "read_file", risk: "local", summary: "x", now: T0 });
  assert.deepEqual(verdict, { outcome: "block" });
  assert.deepEqual(listPending(db, { ownerId, now: T0 }), []);
});

test("internet, irreversible and uncategorized tools wait for approval by default", () => {
  const db = openDb(join(tmp, "app.db"));
  for (const risk of ["internet", "irreversible", undefined] as const) {
    const v = checkTool(db, { ownerId, botId: "b1", tool: `tool_${risk}`, risk, summary: "do it", now: T0 });
    assert.equal(v.outcome, "pending", `risk ${risk}`);
  }
  assert.deepEqual(
    listPending(db, { ownerId, now: T0 }).map((a) => [a.tool, a.status]),
    [
      ["tool_internet", "pending"],
      ["tool_irreversible", "pending"],
      ["tool_undefined", "pending"],
    ],
  );
});

test("an explicit approval rule asks even for a local tool", () => {
  const db = openDb(join(tmp, "app.db"));
  setRule(db, { ownerId, botId: "b1", tool: "read_file", rule: "approval" });
  const v = checkTool(db, { ownerId, botId: "b1", tool: "read_file", risk: "local", summary: "x", now: T0 });
  assert.equal(v.outcome, "pending");
});

test("approval-pending then approved: stays blocked until a person answers", () => {
  const db = openDb(join(tmp, "app.db"));
  const v = checkTool(db, { ownerId, botId: "b1", tool: "post_tweet", risk: "internet", summary: "tweet hello", now: T0 });
  const id = pendingId(v);

  assert.equal(getApproval(db, { ownerId, id, now: at(MINUTE) })?.status, "pending");
  assert.equal(resolveApproval(db, { ownerId, id, decision: "approved", now: at(2 * MINUTE) }), true);

  const approval = getApproval(db, { ownerId, id, now: at(3 * MINUTE) });
  assert.equal(approval?.status, "approved");
  assert.equal(approval?.summary, "tweet hello");
  assert.equal(approval?.decidedAt, at(2 * MINUTE).toISOString());
  assert.deepEqual(listPending(db, { ownerId, now: at(3 * MINUTE) }), []);
});

test("deny: a denied request stays denied and cannot be flipped to approved", () => {
  const db = openDb(join(tmp, "app.db"));
  const id = pendingId(checkTool(db, { ownerId, botId: "b1", tool: "delete_repo", risk: "irreversible", summary: "x", now: T0 }));

  assert.equal(resolveApproval(db, { ownerId, id, decision: "denied", now: at(MINUTE) }), true);
  assert.equal(resolveApproval(db, { ownerId, id, decision: "approved", now: at(2 * MINUTE) }), false);
  assert.equal(getApproval(db, { ownerId, id, now: at(3 * MINUTE) })?.status, "denied");
});

test("timeout: nobody answers by the deadline, so the request is denied and a late approval is refused", () => {
  const db = openDb(join(tmp, "app.db"));
  const v = checkTool(db, { ownerId, botId: "b1", tool: "post_tweet", risk: "internet", summary: "x", ttlMs: 5 * MINUTE, now: T0 });
  const id = pendingId(v);
  assert.equal(v.outcome === "pending" && v.expiresAt, at(5 * MINUTE).toISOString());

  assert.equal(getApproval(db, { ownerId, id, now: at(5 * MINUTE - 1) })?.status, "pending");
  const expired = getApproval(db, { ownerId, id, now: at(5 * MINUTE) });
  assert.equal(expired?.status, "timed_out");
  assert.equal(expired?.decidedAt, at(5 * MINUTE).toISOString());
  assert.deepEqual(listPending(db, { ownerId, now: at(5 * MINUTE) }), []);

  assert.equal(resolveApproval(db, { ownerId, id, decision: "approved", now: at(6 * MINUTE) }), false);
  assert.equal(getApproval(db, { ownerId, id, now: at(7 * MINUTE) })?.status, "timed_out");
});

test("an answer that arrives after the deadline loses even when nothing read the row first", () => {
  const db = openDb(join(tmp, "app.db"));
  const id = pendingId(checkTool(db, { ownerId, botId: "b1", tool: "post_tweet", risk: "internet", summary: "x", ttlMs: MINUTE, now: T0 }));

  assert.equal(resolveApproval(db, { ownerId, id, decision: "approved", now: at(2 * MINUTE) }), false);
  assert.equal(getApproval(db, { ownerId, id, now: at(2 * MINUTE) })?.status, "timed_out");
});

test("startup closes every owner's pending requests, leaves decided ones alone, and refuses a late answer", () => {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT INTO users (id, name) VALUES ('bob', 'Bob')").run();
  const bob = "bob" as OwnerId;
  const ask = (owner: OwnerId) => pendingId(checkTool(db, { ownerId: owner, botId: "b1", tool: "post_tweet", risk: "internet", summary: "x", now: T0 }));
  const mine = ask(ownerId);
  const bobs = ask(bob);
  const decided = ask(ownerId);
  resolveApproval(db, { ownerId, id: decided, decision: "denied", now: T0 });
  const overdue = pendingId(checkTool(db, { ownerId, botId: "b1", tool: "post_tweet", risk: "internet", summary: "x", ttlMs: 1, now: T0 }));

  assert.equal(expireAllPending(db, at(MINUTE)), 3);
  assert.equal(expireAllPending(db, at(2 * MINUTE)), 0, "a second call changes nothing");
  assert.deepEqual([listPending(db, { ownerId, now: at(MINUTE) }), listPending(db, { ownerId: bob, now: at(MINUTE) })], [[], []]);
  assert.equal(getApproval(db, { ownerId, id: mine, now: at(MINUTE) })?.status, "timed_out");
  assert.equal(getApproval(db, { ownerId, id: mine, now: at(MINUTE) })?.decidedAt, at(MINUTE).toISOString());
  assert.equal(getApproval(db, { ownerId: bob, id: bobs, now: at(MINUTE) })?.status, "timed_out");
  assert.equal(getApproval(db, { ownerId, id: overdue, now: at(MINUTE) })?.decidedAt, at(1).toISOString(), "one already overdue timed out at its deadline");
  assert.equal(getApproval(db, { ownerId, id: decided, now: at(MINUTE) })?.status, "denied");
  assert.equal(resolveApproval(db, { ownerId, id: mine, decision: "approved", now: at(MINUTE) }), false);
});

test("rules and decisions survive closing and reopening the database", () => {
  const path = join(tmp, "app.db");
  const first = openDb(path);
  setRule(first, { ownerId, botId: "b1", tool: "send_email", rule: "block" });
  const id = pendingId(checkTool(first, { ownerId, botId: "b1", tool: "post_tweet", risk: "internet", summary: "x", now: T0 }));
  resolveApproval(first, { ownerId, id, decision: "approved", now: at(MINUTE) });
  first.close();

  const second = openDb(path);
  assert.deepEqual(checkTool(second, { ownerId, botId: "b1", tool: "send_email", risk: "internet", summary: "x", now: T0 }), { outcome: "block" });
  assert.equal(getApproval(second, { ownerId, id, now: at(2 * MINUTE) })?.status, "approved");
});

test("rules are per bot, and a rule can be replaced", () => {
  const db = openDb(join(tmp, "app.db"));
  const ask = (botId: string) => checkTool(db, { ownerId, botId, tool: "post_tweet", risk: "internet", summary: "x", now: T0 }).outcome;

  setRule(db, { ownerId, botId: "b1", tool: "post_tweet", rule: "allow" });
  assert.equal(ask("b1"), "allow");
  assert.equal(ask("b2"), "pending");

  setRule(db, { ownerId, botId: "b1", tool: "post_tweet", rule: "block" });
  assert.equal(ask("b1"), "block");
});

test("another owner can neither see nor answer a request, and has its own rules", () => {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT INTO users (id, name) VALUES ('bob', 'Bob')").run();
  const bob = "bob" as OwnerId;
  setRule(db, { ownerId, botId: "b1", tool: "post_tweet", rule: "allow" });
  const id = pendingId(checkTool(db, { ownerId: bob, botId: "b1", tool: "post_tweet", risk: "internet", summary: "x", now: T0 }));

  assert.equal(getApproval(db, { ownerId, id, now: T0 }), undefined);
  assert.equal(resolveApproval(db, { ownerId, id, decision: "approved", now: T0 }), false);
  assert.equal(getApproval(db, { ownerId: bob, id, now: T0 })?.status, "pending");
});

test("a ttl that is not a positive number is rejected instead of making a request that never expires", () => {
  const db = openDb(join(tmp, "app.db"));
  for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => checkTool(db, { ownerId, botId: "b1", tool: "post_tweet", risk: "internet", summary: "x", ttlMs, now: T0 }),
      RangeError,
    );
  }
  assert.deepEqual(listPending(db, { ownerId, now: T0 }), []);
});
