import { chmodSync, copyFileSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { unknownMigrations } from "./migrate.ts";

/** `app-20261201T120000123Z.db`. Names sort in time order, so "newest" is the last name. */
const BACKUP_NAME = /^app-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z\.db$/;
const PARTIAL = ".partial";

export const stamp = (at: Date): string => at.toISOString().replace(/[-:.]/g, "");

/** When a backup file was taken, read from its name. */
export const takenAt = (name: string): number => {
  const [, y, mo, d, h, mi, sec, ms] = BACKUP_NAME.exec(name)!;
  return Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${sec}.${ms}Z`);
};

/** Backup files in `dir`, oldest first. */
export const listBackups = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((f) => BACKUP_NAME.test(f)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
};

/**
 * Take a consistent snapshot of `db` into `dir` while the app keeps using it (SQLite's online backup, so
 * it copies a point in time, WAL included, not a torn file). It writes a `.partial` file and renames it
 * when whole, so a crash never leaves something that looks like a backup and is not. Then it keeps only
 * the newest `keep` backups and removes stale `.partial` files. Running it twice is safe.
 * If `signal` aborts while the copy runs, the copy is deleted instead of becoming a backup, and it throws
 * the signal's reason.
 */
export async function backupNow(db: DatabaseSync, dir: string, opts: { keep?: number; now?: Date; signal?: AbortSignal } = {}): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const name = `app-${stamp(opts.now ?? new Date())}.db`;
  const final = join(dir, name);
  const partial = `${final}${PARTIAL}`;
  await backup(db, partial);
  if (opts.signal?.aborted) {
    rmSync(partial, { force: true });
    opts.signal.throwIfAborted();
  }
  renameSync(partial, final);

  for (const f of readdirSync(dir)) if (f.endsWith(PARTIAL)) rmSync(join(dir, f), { force: true });
  const all = listBackups(dir);
  for (const f of all.slice(0, Math.max(0, all.length - (opts.keep ?? 7)))) rmSync(join(dir, f));
  return final;
}

/**
 * Restore a backup into a new database file. It will not overwrite `dest`. The copy is checked with
 * SQLite's own integrity check, and must hold a Deorbital schema this build knows, before it is moved into
 * place, so a bad backup never becomes the live db.
 * Open the result with `openDb`, which also applies any migrations newer than the backup.
 */
export function restoreBackup(file: string, dest: string): void {
  const tmp = `${dest}${PARTIAL}`;
  try {
    copyFileSync(file, tmp);
    // The copy keeps the backup's mode, and a read-only backup must not become a read-only database.
    chmodSync(tmp, statSync(tmp).mode | 0o200);
    const check = new DatabaseSync(tmp);
    try {
      const rows = check.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
      if (rows.length !== 1 || rows[0]!.integrity_check !== "ok") throw new Error(`${file} failed the integrity check`);
      // An empty file passes the integrity check as an empty database.
      if (!check.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'").get()) throw new Error(`${file} is not a Deorbital database`);
      const unknown = unknownMigrations(check);
      if (unknown.length > 0) throw new Error(`${file} is from a newer Deorbital, with migrations this build does not have: ${unknown.join(", ")}`);
    } finally {
      check.close();
    }
    // `link` fails if `dest` exists, so this cannot replace a live database.
    linkSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Back up every `everyMs`, and once now if the newest backup is missing or older than that, so a machine
 * that was off for a day does not wait a full interval for its first backup. A failed backup goes to
 * `onError` and the next tick tries again. This timer is the seam for the scheduler (#19): that
 * scheduler can drop the timer and call `backupNow` on a cron entry instead.
 * `stop()` calls off a backup in progress, so no backup is written after it, and resolves once that
 * backup's copy is deleted. Close `db` only after it resolves.
 */
export function startBackups(
  db: DatabaseSync,
  opts: { dir: string; everyMs: number; keep?: number; onError: (err: Error) => void; now?: () => Date },
): { stop(): Promise<void> } {
  const now = opts.now ?? (() => new Date());
  const stopping = new AbortController();
  let running: Promise<void> | undefined;
  const tick = async (onlyIfDue: boolean) => {
    try {
      const newest = listBackups(opts.dir).at(-1);
      if (!onlyIfDue || newest === undefined || now().getTime() - takenAt(newest) >= opts.everyMs) {
        await backupNow(db, opts.dir, { keep: opts.keep, now: now(), signal: stopping.signal });
      }
    } catch (err) {
      if (err !== stopping.signal.reason) opts.onError(err as Error);
    }
  };
  const run = (onlyIfDue: boolean) => {
    if (running) return;
    running = tick(onlyIfDue).finally(() => {
      running = undefined;
    });
  };

  run(true);
  const timer = setInterval(() => run(false), opts.everyMs);
  timer.unref();
  return {
    stop: async () => {
      clearInterval(timer);
      stopping.abort();
      await running;
    },
  };
}
