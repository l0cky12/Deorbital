import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");

/** Tables that hold no owned records. Everything else needs an owner. */
const OWNERLESS = new Set(["users", "schema_migrations"]);

type ColumnInfo = { name: string; notnull: number };
type ForeignKey = { from: string; table: string; to: string };

/**
 * Apply every unapplied `NNNN_name.sql` in `dir`, in filename order, each in its own
 * transaction. Safe to rerun and safe to run from two processes at once.
 */
export function migrate(db: DatabaseSync, dir: string = MIGRATIONS_DIR): string[] {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name       TEXT PRIMARY KEY,
       applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     )`,
  );

  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const applied = db.prepare("SELECT name FROM schema_migrations").all() as { name: string }[];
  const missing = applied.map((r) => r.name).filter((n) => !files.includes(n));
  if (missing.length > 0) {
    throw new Error(`database has migrations this build does not: ${missing.join(", ")}`);
  }

  const ran: string[] = [];
  for (const file of files) {
    // IMMEDIATE takes the write lock first, so a concurrent migrator waits, then sees the row below.
    db.exec("BEGIN IMMEDIATE");
    try {
      if (db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(file)) {
        db.exec("COMMIT");
        continue;
      }
      db.exec(readFileSync(join(dir, file), "utf8"));
      db.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(file);
      assertEveryTableHasOwner(db, file);
      db.exec("COMMIT");
      ran.push(file);
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  return ran;
}

function assertEveryTableHasOwner(db: DatabaseSync, migration: string): void {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];

  for (const { name } of tables) {
    if (OWNERLESS.has(name)) continue;
    const owner = (db.prepare(`PRAGMA table_info("${name}")`).all() as ColumnInfo[]).find(
      (c) => c.name === "owner_id",
    );
    const fks = db.prepare(`PRAGMA foreign_key_list("${name}")`).all() as ForeignKey[];
    const ok =
      owner?.notnull === 1 &&
      fks.some((fk) => fk.from === "owner_id" && fk.table === "users" && fk.to === "id");
    if (!ok) {
      throw new Error(
        `${migration}: table "${name}" must have "owner_id TEXT NOT NULL REFERENCES users(id)"`,
      );
    }
  }
}
