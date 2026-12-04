import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");

/** Tables that hold no owned records. Everything else needs an owner. */
const OWNERLESS = new Set(["users", "schema_migrations"]);

/** The first line of a migration that rebuilds a table with foreign keys off. The runner checks the keys before it commits. */
export const REBUILD_MARKER = "-- rebuild-table: foreign keys off";

type ColumnInfo = { name: string; notnull: number };
type ForeignKey = { from: string; table: string; to: string };

const migrationFiles = (dir: string): string[] => readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

/** Migrations recorded in `db` that this build does not have, as in a database a newer build wrote. */
export function unknownMigrations(db: DatabaseSync, dir: string = MIGRATIONS_DIR): string[] {
  const files = migrationFiles(dir);
  const applied = db.prepare("SELECT name FROM schema_migrations").all() as { name: string }[];
  return applied.map((r) => r.name).filter((n) => !files.includes(n));
}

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

  const files = migrationFiles(dir);
  const missing = unknownMigrations(db, dir);
  if (missing.length > 0) {
    throw new Error(`database has migrations this build does not: ${missing.join(", ")}`);
  }

  const ran: string[] = [];
  for (const file of files) {
    const sql = readFileSync(join(dir, file), "utf8");
    // A migration that rebuilds a table other tables point at must run with foreign keys off, or dropping the old table
    // cascades into its children. The pragma has no effect inside a transaction, so it is set around it.
    const rebuild = sql.startsWith(REBUILD_MARKER);
    if (rebuild) db.exec("PRAGMA foreign_keys = OFF");
    try {
      // IMMEDIATE takes the write lock first, so a concurrent migrator waits, then sees the row below.
      db.exec("BEGIN IMMEDIATE");
      try {
        if (db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(file)) {
          db.exec("COMMIT");
          continue;
        }
        db.exec(sql);
        db.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(file);
        assertEveryTableHasOwner(db, file);
        if (rebuild && db.prepare("PRAGMA foreign_key_check").all().length > 0) throw new Error(`${file}: the rebuild left rows with a missing parent`);
        db.exec("COMMIT");
        ran.push(file);
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    } finally {
      if (rebuild) db.exec("PRAGMA foreign_keys = ON");
    }
  }
  return ran;
}

function assertEveryTableHasOwner(db: DatabaseSync, migration: string): void {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];

  const virtual = tables.filter((t) => isVirtual(db, t.name)).map((t) => t.name);
  for (const { name } of tables) {
    if (OWNERLESS.has(name)) continue;
    // A virtual table (full-text search) keeps its data in shadow tables SQLite makes. They cannot carry a
    // foreign key, so the virtual table itself is what must name an owner column.
    if (virtual.some((v) => name.startsWith(`${v}_`))) continue;
    if (virtual.includes(name)) {
      const hasOwner = (db.prepare(`PRAGMA table_info("${name}")`).all() as ColumnInfo[]).some((c) => c.name === "owner_id");
      if (!hasOwner) throw new Error(`${migration}: virtual table "${name}" must have an "owner_id" column`);
      continue;
    }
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

function isVirtual(db: DatabaseSync, table: string): boolean {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string | null };
  return /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql ?? "");
}
