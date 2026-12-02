import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { listBackups, restoreBackup, stamp, takenAt } from "./backup.ts";

// Run with `npm run restore` to list the backups, or `npm run restore -- <backup file>` to put one back.
// Reads the same DEORBITAL_DATA_DIR as the server. The server must be stopped first.
const dataDir = resolve(process.env.DEORBITAL_DATA_DIR ?? "data");
const live = join(dataDir, "app.db");
const backupsDir = join(dataDir, "backups");
const chosen = process.argv[2];

/** Why the command will not go on. It leaves the current database as it was. */
class Refused extends Error {}

/**
 * Whether another process, which can only be the server, has `path` open. The server's connection holds
 * a shared lock for as long as it is open, so an exclusive lock that fails at once means it is running.
 * A crash or a clean stop releases the lock. Plain `DatabaseSync`, not `openDb`, which would migrate.
 */
function inUse(path: string): boolean {
  if (!existsSync(path)) return false;
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
    db.exec("ROLLBACK");
    return false;
  } catch (err) {
    // Any other error, such as a damaged app.db, says nothing about the server, and a damaged
    // database is what a restore is for.
    return (err as Error).message.includes("database is locked");
  } finally {
    db.close();
  }
}

function list(): void {
  const names = listBackups(backupsDir).reverse();
  if (names.length === 0) {
    console.log(`Deorbital: no backups in ${backupsDir}`);
  } else {
    console.log(`Backups in ${backupsDir}, newest first:`);
    for (const name of names) {
      console.log(`  ${name}  taken ${new Date(takenAt(name)).toISOString().slice(0, 19).replace("T", " ")} UTC`);
    }
    console.log("Stop the server first, then restore one with: npm run restore -- <file>");
  }
}

/**
 * End every way in that the backup still holds: sign-in sessions, unused pairing codes, and paired laptops, which are
 * revoked and must pair again. A session or laptop ended after the backup was taken must not come back with it. A
 * backup older than a table has nothing in it to end.
 */
function endAccess(file: string): void {
  const db = new DatabaseSync(file);
  const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
  try {
    if (has("sessions")) db.exec("DELETE FROM sessions");
    if (has("pairing_codes")) db.exec("DELETE FROM pairing_codes");
    if (has("devices")) db.prepare("UPDATE devices SET status = 'revoked', revoked_at = ? WHERE status = 'active'").run(new Date().toISOString());
  } finally {
    db.close();
  }
}

function restore(chosen: string): void {
  // A bare name, as `npm run restore` lists them, is in the backups folder. A path is from where the owner
  // ran npm, which `npm run` records in INIT_CWD before it moves to the package folder.
  const file = basename(chosen) === chosen ? join(backupsDir, chosen) : resolve(process.env.INIT_CWD ?? ".", chosen);
  if (!existsSync(file)) throw new Refused(`no backup at ${file}. Run npm run restore to list them. ${live} is unchanged.`);

  // Check the backup into a staging folder of this run's own first, so a bad one never touches the
  // current database. It sits in the data folder so the final link stays on one filesystem.
  mkdirSync(dataDir, { recursive: true });
  const staging = mkdtempSync(join(dataDir, "restoring-"));
  const staged = join(staging, "app.db");
  try {
    try {
      restoreBackup(file, staged);
    } catch (err) {
      throw new Refused(`${file} cannot be restored: ${(err as Error).message}. ${live} is unchanged.`);
    }
    endAccess(staged);
    if (inUse(live)) throw new Refused(`${live} is open in another process, so the server looks to be running. Stop the server first, then run this again.`);

    // Move the database aside with its write-ahead log and shared-memory files under one name, so
    // SQLite still pairs them and rows a crash left in the log are kept. Hard links never overwrite, and
    // the old names go only once every file has its new one, so a failure leaves app.db where it was.
    const aside = join(dataDir, `app-before-restore-${stamp(new Date())}.db`);
    const files = ["", "-wal", "-shm"].filter((suffix) => existsSync(live + suffix));
    for (const suffix of files) linkSync(live + suffix, aside + suffix);
    for (const suffix of files) rmSync(live + suffix);
    linkSync(staged, live);
    console.log(`Deorbital: restored ${file} into ${live}`);
    if (existsSync(aside)) console.log(`The database it replaced is now ${aside}`);
    console.log("Start the server. It brings the restored database up to the current schema.");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

try {
  if (chosen === undefined) list();
  else restore(chosen);
} catch (err) {
  if (!(err instanceof Refused)) throw err;
  console.error(`Deorbital: ${err.message}`);
  process.exitCode = 1;
}
