import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listBackups, startBackups } from "../src/db/backup.ts";
import { openDb } from "../src/db/open.ts";

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "probe-backup2-")); });
afterEach(() => rmSync(tmp, { recursive: true, force: true }));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Deterministic version of PROBE3: the backup is slow enough that several interval ticks fire while it runs,
// and stop() lands in the middle of it.
test("PROBE5 ticks that fire during a slow backup do not make stop() resolve before that backup is done", async () => {
  const live = openDb(join(tmp, "app.db"));
  live.exec("CREATE TABLE bulk (id INTEGER PRIMARY KEY, blob TEXT)");
  const chunk = "x".repeat(200_000);
  live.exec("BEGIN");
  const ins = live.prepare("INSERT INTO bulk (blob) VALUES (?)");
  for (let i = 0; i < 400; i++) ins.run(chunk);
  live.exec("COMMIT");
  const dir = join(tmp, "backups");
  const schedule = startBackups(live, { dir, everyMs: 8, keep: 100, onError: () => {} });
  await wait(30); // several 8 ms ticks have fired and been skipped while the first backup runs
  await schedule.stop();
  const after = listBackups(dir);
  await wait(400);
  assert.deepEqual(listBackups(dir), after, "a backup landed after stop resolved");
  assert.equal(after.length, 1, "the backup that was running when stop was called is complete");
  live.close();
});
