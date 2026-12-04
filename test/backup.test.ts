import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { backupNow, listBackups, restoreBackup, startBackups } from "../src/db/backup.ts";
import { MIGRATIONS_DIR } from "../src/db/migrate.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";

const MIGRATION_COUNT = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).length;

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-backup-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const addUser = (db: DatabaseSync, id: string) => db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(id, id);
const userIds = (db: DatabaseSync) => (db.prepare("SELECT id FROM users ORDER BY id").all() as { id: string }[]).map((r) => r.id);
const at = (iso: string) => new Date(iso);

test("a backup restores into a fresh database that passes a smoke query", async () => {
  const live = openDb(join(tmp, "app.db"));
  addUser(live, "alice");
  addUser(live, "bob");
  const file = await backupNow(live, join(tmp, "backups"), { now: at("2026-12-01T12:00:00.123Z") });
  addUser(live, "carol"); // written after the backup, so it must not be in it
  live.close();
  assert.equal(file, join(tmp, "backups", "app-20261201T120000123Z.db"));

  const fresh = join(tmp, "restored.db");
  restoreBackup(file, fresh);
  const restored = openDb(fresh);
  assert.deepEqual(userIds(restored), ["alice", "bob", LOCAL_OWNER], "the data at backup time is back, and nothing after it");
  assert.equal((restored.prepare("SELECT count(*) AS n FROM schema_migrations").get() as { n: number }).n, MIGRATION_COUNT);
  assert.deepEqual(restored.prepare("PRAGMA integrity_check").all().map((r) => ({ ...r })), [{ integrity_check: "ok" }]);
  assert.equal(restored.prepare("PRAGMA foreign_key_check").all().length, 0);
  restored.close();
});

test("a backup taken while the app is open leaves one file, with no journal or partial files beside it", async () => {
  const live = openDb(join(tmp, "app.db"));
  addUser(live, "alice");
  await backupNow(live, join(tmp, "backups"));
  assert.equal(readdirSync(join(tmp, "backups")).length, 1);
  assert.equal(listBackups(join(tmp, "backups")).length, 1);
  live.close();
});

test("restore never overwrites an existing database, and rejects a corrupt backup without leaving a file", async () => {
  const live = openDb(join(tmp, "app.db"));
  const file = await backupNow(live, join(tmp, "backups"));
  live.close();

  assert.throws(() => restoreBackup(file, join(tmp, "app.db")), /EEXIST/);
  assert.equal(listBackups(join(tmp, "backups")).length, 1);

  const bad = join(tmp, "bad.db");
  writeFileSync(bad, "this is not a database, and it is long enough to look like one ".repeat(100));
  const dest = join(tmp, "from-bad.db");
  assert.throws(() => restoreBackup(bad, dest));
  assert.ok(!existsSync(dest) && !existsSync(`${dest}.partial`));
});

test("only the newest `keep` backups stay, and a stale partial file from a crash is removed", async () => {
  const live = openDb(join(tmp, "app.db"));
  const dir = join(tmp, "backups");
  for (const day of ["01", "02", "03", "04"]) await backupNow(live, dir, { keep: 2, now: at(`2026-12-${day}T00:00:00.000Z`) });
  writeFileSync(join(dir, "app-20261201T000000000Z.db.partial"), "half a backup");
  writeFileSync(join(dir, "notes.txt"), "not a backup, left alone");
  await backupNow(live, dir, { keep: 2, now: at("2026-12-05T00:00:00.000Z") });

  assert.deepEqual(listBackups(dir), ["app-20261204T000000000Z.db", "app-20261205T000000000Z.db"]);
  assert.deepEqual(readdirSync(dir).sort(), ["app-20261204T000000000Z.db", "app-20261205T000000000Z.db", "notes.txt"]);
  live.close();
});

test("running the same backup twice converges on one file", async () => {
  const live = openDb(join(tmp, "app.db"));
  const dir = join(tmp, "backups");
  const now = at("2026-12-01T00:00:00.000Z");
  await backupNow(live, dir, { now });
  await backupNow(live, dir, { now });
  assert.equal(listBackups(dir).length, 1);
  live.close();
});

test("a missing backup folder lists as empty", () => {
  assert.deepEqual(listBackups(join(tmp, "nope")), []);
});

const until = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 20));
};

test("scheduled backups take one at start when none exists, then one each interval, and stop when asked", async () => {
  const live = openDb(join(tmp, "app.db"));
  const dir = join(tmp, "backups");
  const errors: Error[] = [];
  const schedule = startBackups(live, { dir, everyMs: 40, keep: 100, onError: (e) => errors.push(e) });
  await until(() => listBackups(dir).length >= 3);
  await schedule.stop();
  const count = listBackups(dir).length;
  assert.ok(count >= 3, `expected a start backup plus ticks, got ${count}`);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(listBackups(dir).length, count, "no backups after stop");
  assert.deepEqual(errors, []);
  live.close();
});

test("#162: stop during a backup waits for it, and no backup is written after stop resolves", async () => {
  const live = openDb(join(tmp, "app.db"));
  const dir = join(tmp, "backups");
  const errors: Error[] = [];
  // No backup exists, so the start backup begins right away and is still being written when stop is called.
  const schedule = startBackups(live, { dir, everyMs: 3_600_000, onError: (e) => errors.push(e) });
  await schedule.stop();
  const after = listBackups(dir);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(listBackups(dir), after, "no backup lands after stop resolves");
  assert.equal(after.length, 1, "the backup already running when stop was called finished");
  assert.deepEqual(errors, []);
  live.close();
});

// Four of nine agent fixes in the doc-ablation eval let a tick that was skipped because a backup was running replace the
// promise stop() waits for, so stop() resolved while that backup was still being written. A large database makes the first
// backup outlast several interval ticks, so the bug shows every time instead of only on a loaded machine.
test("#162: ticks that fire during a slow backup do not make stop() resolve before that backup is done", async () => {
  const live = openDb(join(tmp, "app.db"));
  live.exec("CREATE TABLE bulk (id INTEGER PRIMARY KEY, blob TEXT)");
  const chunk = "x".repeat(200_000);
  live.exec("BEGIN");
  const insert = live.prepare("INSERT INTO bulk (blob) VALUES (?)");
  for (let i = 0; i < 400; i++) insert.run(chunk);
  live.exec("COMMIT");
  const dir = join(tmp, "backups");
  const schedule = startBackups(live, { dir, everyMs: 8, keep: 100, onError: () => {} });
  await new Promise((r) => setTimeout(r, 30)); // several ticks have fired and been skipped while the first backup runs
  await schedule.stop();
  const after = listBackups(dir);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(listBackups(dir), after, "no backup lands after stop resolves");
  assert.equal(after.length, 1, "the backup that was running when stop was called is complete");
  live.close();
});

test("a recent backup means no extra one at start, and an old one means a backup now", async () => {
  const live = openDb(join(tmp, "app.db"));
  const dir = join(tmp, "backups");
  const noop = () => {};
  await backupNow(live, dir, { now: at("2026-12-01T00:00:00.000Z") });

  const recent = startBackups(live, { dir, everyMs: 3_600_000, onError: noop, now: () => at("2026-12-01T00:30:00.000Z") });
  await new Promise((r) => setTimeout(r, 100));
  await recent.stop();
  assert.equal(listBackups(dir).length, 1, "the last backup is 30 minutes old, so the hourly one is not due");

  const stale = startBackups(live, { dir, everyMs: 3_600_000, onError: noop, now: () => at("2026-12-01T05:00:00.000Z") });
  await until(() => listBackups(dir).length === 2);
  await stale.stop();
  assert.deepEqual(listBackups(dir), ["app-20261201T000000000Z.db", "app-20261201T050000000Z.db"]);
  live.close();
});

test("a failed backup goes to onError, and the schedule keeps running", async () => {
  const live = openDb(join(tmp, "app.db"));
  const blocked = join(tmp, "not-a-folder");
  writeFileSync(blocked, "a file where the backup folder should be");
  const errors: Error[] = [];
  const schedule = startBackups(live, { dir: blocked, everyMs: 30, onError: (e) => errors.push(e) });
  await until(() => errors.length >= 2);
  await schedule.stop();
  assert.ok(errors.length >= 2, "it tried again after failing");
  live.close();
});
