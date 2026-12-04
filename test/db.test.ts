import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { COMPUTER_TABLES } from "./fixtures/legacy-computer-db.ts";

const REAL_MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).length;

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A migrations dir holding the real migrations plus `extra` files. */
function migrationsWith(extra: Record<string, string>): string {
  const dir = mkdtempSync(join(tmp, "migrations-"));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  for (const [name, sql] of Object.entries(extra)) writeFileSync(join(dir, name), sql);
  return dir;
}

const NOTES_OK = `CREATE TABLE notes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id),
  body TEXT NOT NULL
);`;

test("a fresh file database gets the schema and the local owner, and reopening changes nothing", () => {
  const path = join(tmp, "app.db");

  const first = openDb(path);
  const users = first.prepare("SELECT id FROM users").all();
  assert.deepEqual(users.map((u) => u.id), [LOCAL_OWNER]);
  const applied = first.prepare("SELECT name, applied_at FROM schema_migrations").all();
  assert.equal(applied.length, REAL_MIGRATIONS);
  first.close();

  const second = openDb(path);
  assert.deepEqual(second.prepare("SELECT name, applied_at FROM schema_migrations").all(), applied);
  assert.equal(second.prepare("SELECT count(*) AS n FROM users").get()?.n, 1);
  second.close();
});

test("a migration that adds an owned table applies, and the database enforces the owner", () => {
  const db = openDb(join(tmp, "app.db"));
  assert.deepEqual(migrate(db, migrationsWith({ "0099_notes.sql": NOTES_OK })), ["0099_notes.sql"]);

  const insert = db.prepare("INSERT INTO notes (id, owner_id, body) VALUES (?, ?, ?)");
  insert.run("n1", LOCAL_OWNER, "mine");
  assert.throws(() => insert.run("n2", "nobody", "orphan"), /FOREIGN KEY/);
  assert.throws(() => insert.run("n3", null, "ownerless"), /NOT NULL/);

  db.prepare("INSERT INTO users (id, name) VALUES ('bob', 'Bob')").run();
  insert.run("n4", "bob", "bob's");
  const mine = db.prepare("SELECT id FROM notes WHERE owner_id = ?").all(LOCAL_OWNER);
  assert.deepEqual(mine.map((n) => n.id), ["n1"]);
});

test("a virtual table must name an owner column, and its shadow tables are not asked for one", () => {
  const db = openDb(join(tmp, "app.db"));
  const bad = "CREATE VIRTUAL TABLE notes_fts USING fts5(body);";
  assert.throws(() => migrate(db, migrationsWith({ "0099_fts.sql": bad })), /virtual table "notes_fts" must have an "owner_id" column/);
  const ok = "CREATE VIRTUAL TABLE notes_fts USING fts5(body, owner_id UNINDEXED);";
  assert.deepEqual(migrate(db, migrationsWith({ "0099_fts.sql": ok })), ["0099_fts.sql"]);
});

for (const [why, sql] of [
  ["has no owner_id", "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL);"],
  [
    "has a nullable owner_id",
    "CREATE TABLE notes (id TEXT PRIMARY KEY, owner_id TEXT REFERENCES users(id));",
  ],
  [
    "has owner_id with no foreign key to users",
    "CREATE TABLE notes (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL);",
  ],
] as const) {
  test(`a migration whose table ${why} is rejected and leaves no trace`, () => {
    const db = openDb(join(tmp, "app.db"));
    assert.throws(() => migrate(db, migrationsWith({ "0099_bad.sql": sql })), /must have "owner_id/);

    const table = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'notes'").get();
    assert.equal(table, undefined);
    const recorded = db.prepare("SELECT 1 AS x FROM schema_migrations WHERE name = '0099_bad.sql'").get();
    assert.equal(recorded, undefined);

    // Fixing the migration lets the same database move forward.
    assert.deepEqual(migrate(db, migrationsWith({ "0099_bad.sql": NOTES_OK })), ["0099_bad.sql"]);
  });
}

test("a fresh database has none of the computer use tables", () => {
  const db = openDb(":memory:");
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  for (const t of COMPUTER_TABLES) assert.ok(!names.includes(t), `${t} is gone`);
  assert.ok((db.prepare("PRAGMA table_info(approvals)").all() as { name: string }[]).some((c) => c.name === "detail"));
  db.close();
});

test("a database that is ahead of this build's migrations refuses to open", () => {
  const path = join(tmp, "app.db");
  const db = openDb(path);
  migrate(db, migrationsWith({ "0099_notes.sql": NOTES_OK }));
  db.close();
  assert.throws(() => openDb(path), /0099_notes\.sql/);
});

test("a second connection to a migrated file database applies nothing", () => {
  const path = join(tmp, "app.db");
  const a = new DatabaseSync(path);
  const b = new DatabaseSync(path);
  for (const db of [a, b]) db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  const ranA = migrate(a);
  const ranB = migrate(b);
  assert.equal(ranA.length + ranB.length, REAL_MIGRATIONS);
  assert.equal(a.prepare("SELECT count(*) AS n FROM users").get()?.n, 1);
});
