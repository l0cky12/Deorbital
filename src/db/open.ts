import { DatabaseSync } from "node:sqlite";
import { migrate } from "./migrate.ts";

/**
 * Open the database at `path` (or ":memory:"), enforce foreign keys, and bring the schema up to date. `secure_delete`
 * zeroes deleted rows, so a deleted screenshot is not left in free pages for a backup to copy.
 */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;");
  migrate(db);
  return db;
}
