import { DatabaseSync } from "node:sqlite";
import { migrate } from "./migrate.ts";

/** Open the database at `path` (or ":memory:"), enforce foreign keys, and bring the schema up to date. */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}
