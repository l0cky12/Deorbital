import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listBackups, startBackups } from "../src/db/backup.ts";
import { openDb } from "../src/db/open.ts";

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "probe-backup-")); });
afterEach(() => rmSync(tmp, { recursive: true, force: true }));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("PROBE1 stop during a backup waits for it, and no backup is written after stop resolves", async () => {
  const live = openDb(join(tmp, "app.db"));
  const dir = join(tmp, "backups");
  const errors: Error[] = [];
  const schedule = startBackups(live, { dir, everyMs: 3_600_000, onError: (e) => errors.push(e) });
  await schedule.stop();
  const after = listBackups(dir);
  await wait(100);
  assert.deepEqual(listBackups(dir), after, "no backup lands after stop resolves");
  assert.equal(after.length, 1, "the backup already running when stop was called finished");
  assert.deepEqual(errors, []);
  live.close();
});

test("PROBE2 stop returns a promise, resolves when idle, and can be called twice", async () => {
  const live = openDb(join(tmp, "app.db"));
  const dir = join(tmp, "backups");
  const schedule = startBackups(live, { dir, everyMs: 3_600_000, onError: () => {} });
  await wait(300); // the start backup is done
  const p: Promise<void> = schedule.stop();
  assert.ok(p instanceof Promise, "stop() returns a promise");
  const raced = await Promise.race([p.then(() => "resolved"), wait(500).then(() => "hung")]);
  assert.equal(raced, "resolved", "an idle stop resolves at once");
  await schedule.stop();
  live.close();
});

test("PROBE3 under a slow backup, nothing is written after stop resolves, five times in a row", async () => {
  for (let round = 0; round < 5; round++) {
    const root = join(tmp, `r${round}`);
    mkdirSync(root);
    const live = openDb(join(root, "app.db"));
    live.exec("CREATE TABLE IF NOT EXISTS bulk (id INTEGER PRIMARY KEY, blob TEXT)");
    const chunk = "x".repeat(100_000);
    live.exec("BEGIN");
    const ins = live.prepare("INSERT INTO bulk (blob) VALUES (?)");
    for (let i = 0; i < 120; i++) ins.run(chunk);
    live.exec("COMMIT");
    const dir = join(root, "backups");
    const schedule = startBackups(live, { dir, everyMs: 15, keep: 100, onError: () => {} });
    await wait(10 + round * 13); // lands stop() at different points of a tick
    await schedule.stop();
    const after = listBackups(dir);
    await wait(150);
    assert.deepEqual(listBackups(dir), after, `round ${round}: a backup landed after stop resolved`);
    live.close();
  }
});

test("PROBE4 a failing backup does not make stop() reject", async () => {
  const live = openDb(join(tmp, "app.db"));
  const blocked = join(tmp, "blocked");
  writeFileSync(blocked, "a file where the backup folder should be");
  const errors: Error[] = [];
  const schedule = startBackups(live, { dir: blocked, everyMs: 20, onError: (e) => errors.push(e) });
  await wait(80);
  await assert.doesNotReject(schedule.stop());
  assert.ok(errors.length >= 1, "the failure still went to onError");
  const n = errors.length;
  await wait(100);
  assert.equal(errors.length, n, "no new attempt after stop");
  assert.ok(existsSync(blocked));
  live.close();
});
