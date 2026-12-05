import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db/open.ts";
import { COMPUTER_TABLES, buildDatabaseAt0025 } from "./fixtures/legacy-computer-db.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-drop-computer-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const tables = (db: DatabaseSync) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));

test("a database with a paired laptop upgrades, loses the six computer use tables and keeps everything else", () => {
  const path = join(tmp, "app.db");
  buildDatabaseAt0025(path);
  const before = new DatabaseSync(path);
  for (const t of COMPUTER_TABLES) assert.ok(tables(before).includes(t), `${t} exists before the upgrade`);
  const kept = {
    bots: rows(before, "SELECT * FROM bots ORDER BY id"),
    chats: rows(before, "SELECT * FROM conversations ORDER BY id"),
    messages: rows(before, "SELECT * FROM messages ORDER BY id"),
    approvals: rows(before, "SELECT * FROM approvals ORDER BY id"),
    sessions: rows(before, "SELECT * FROM sessions"),
  };
  before.close();

  const db = openDb(path);
  try {
    for (const t of COMPUTER_TABLES) assert.ok(!tables(db).includes(t), `${t} is gone`);
    const was = Object.keys(kept.bots[0]!); // a later migration may add columns to bots; the ones that were there keep their values
    assert.deepEqual(rows(db, "SELECT * FROM bots ORDER BY id").map((r) => Object.fromEntries(was.map((c) => [c, r[c]]))), kept.bots);
    assert.deepEqual(rows(db, "SELECT * FROM conversations ORDER BY id"), kept.chats);
    const said = Object.keys(kept.messages[0]!); // a later migration adds reply_to to messages
    assert.deepEqual(rows(db, "SELECT * FROM messages ORDER BY id").map((r) => Object.fromEntries(said.map((c) => [c, r[c]]))), kept.messages);
    assert.deepEqual(rows(db, "SELECT * FROM approvals ORDER BY id"), kept.approvals, "approvals, including their detail, are unchanged");
    assert.deepEqual(rows(db, "SELECT * FROM sessions"), kept.sessions);
    assert.deepEqual(rows(db, "SELECT bot_id, tool FROM bot_tools ORDER BY bot_id, tool"), [
      { bot_id: "b-driver", tool: "memory" },
      { bot_id: "b-writer", tool: "memory" },
    ]);
    assert.deepEqual(rows(db, "SELECT bot_id, tool, rule FROM tool_rules ORDER BY bot_id, tool"), [
      { bot_id: "b-driver", tool: "memory", rule: "allow" },
      { bot_id: "b-writer", tool: "memory", rule: "allow" },
    ]);
    assert.ok(rows(db, "PRAGMA table_info(approvals)").some((c) => c.name === "detail"), "approvals.detail stays");
    assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
  } finally {
    db.close();
  }
});

test("a second start after the upgrade applies nothing more", () => {
  const path = join(tmp, "app.db");
  buildDatabaseAt0025(path);
  const first = openDb(path);
  const applied = rows(first, "SELECT name, applied_at FROM schema_migrations");
  first.close();
  const second = openDb(path);
  try {
    assert.deepEqual(rows(second, "SELECT name, applied_at FROM schema_migrations"), applied);
    assert.ok(applied.some((r) => r.name === "0026_drop_computer_use.sql"));
  } finally {
    second.close();
  }
});
