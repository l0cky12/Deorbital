import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.ts";
import { LOCAL_OWNER } from "../../src/db/owner.ts";

export const COMPUTER_TABLES = ["computer_secrets", "computer_screenshots", "bot_computer", "link_sequences", "pairing_codes", "devices"];

const AT = "2026-12-01T00:00:00.000Z";

/** The migrations up to and including 0025, the last one before computer use was dropped. */
function migrationsThrough0025(): string {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-0025-"));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  for (const f of readdirSync(dir)) if (f > "0025_zzz") rmSync(join(dir, f));
  return dir;
}

/**
 * Create the database at `path` as it was at migration 0025, holding two bots: "Driver" with a paired laptop, a
 * pairing code, a typeable secret, a screenshot, a `bot_computer` row and a `computer` grant and rule, and "Writer"
 * with only ordinary tools. Both have a chat, and each has an approval, one of them for `computer`.
 */
export function buildDatabaseAt0025(path: string): void {
  const dir = migrationsThrough0025();
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    migrate(db, dir);
    const run = (sql: string, ...args: (string | number | Uint8Array | null)[]) => db.prepare(sql).run(...args);
    run("INSERT INTO providers (id, owner_id, name, kind) VALUES ('p1', ?, 'claude', 'claude_cli')", LOCAL_OWNER);
    for (const [id, name] of [["b-driver", "Driver"], ["b-writer", "Writer"]] as const) {
      run("INSERT INTO bots (id, owner_id, name, instructions, provider_id, model, workspace_path) VALUES (?, ?, ?, '', 'p1', 'sonnet', ?)", id, LOCAL_OWNER, name, `/ws/${id}`);
      run("INSERT INTO conversations (id, owner_id, bot_id) VALUES (?, ?, ?)", `c-${id}`, LOCAL_OWNER, id);
      run("INSERT INTO messages (owner_id, conversation_id, role, content) VALUES (?, ?, 'user', ?)", LOCAL_OWNER, `c-${id}`, `hello ${name}`);
      run("INSERT INTO bot_tools (owner_id, bot_id, tool) VALUES (?, ?, 'memory')", LOCAL_OWNER, id);
      run("INSERT INTO tool_rules (owner_id, bot_id, tool, rule) VALUES (?, ?, 'memory', 'allow')", LOCAL_OWNER, id);
    }
    run("INSERT INTO bot_tools (owner_id, bot_id, tool) VALUES (?, 'b-driver', 'computer')", LOCAL_OWNER);
    run("INSERT INTO tool_rules (owner_id, bot_id, tool, rule) VALUES (?, 'b-driver', 'computer', 'approval')", LOCAL_OWNER);
    run("INSERT INTO devices (id, owner_id, name, platform, secret, created_at) VALUES ('d1', ?, 'Work laptop', 'Linux', x'00', ?)", LOCAL_OWNER, AT);
    run("INSERT INTO pairing_codes (code_hash, owner_id, created_at, expires_at) VALUES (?, ?, ?, '2099-01-01T00:00:00.000Z')", "a".repeat(64), LOCAL_OWNER, AT);
    run("INSERT INTO link_sequences (device_id, direction, owner_id, last_seq) VALUES ('d1', 'to-server', ?, 3)", LOCAL_OWNER);
    run("INSERT INTO bot_computer (owner_id, bot_id, device_id, max_steps, max_minutes, max_spend_usd) VALUES (?, 'b-driver', 'd1', 10, 10, 1)", LOCAL_OWNER);
    run("INSERT INTO computer_screenshots (owner_id, bot_id, mime, width, height, data) VALUES (?, 'b-driver', 'image/jpeg', 1, 1, x'ff')", LOCAL_OWNER);
    run("INSERT INTO computer_secrets (owner_id, name, value) VALUES (?, 'bank login', x'00')", LOCAL_OWNER);
    run("INSERT INTO approvals (owner_id, bot_id, tool, summary, created_at, expires_at, detail) VALUES (?, 'b-driver', 'computer', 'click Save', ?, '2099-01-01T00:00:00.000Z', '{\"summary\":\"click Save\"}')", LOCAL_OWNER, AT);
    run("INSERT INTO approvals (owner_id, bot_id, tool, summary, created_at, expires_at, detail) VALUES (?, 'b-writer', 'memory', 'remember this', ?, '2099-01-01T00:00:00.000Z', '{\"summary\":\"remember this\"}')", LOCAL_OWNER, AT);
    run("INSERT INTO sessions (token_hash, owner_id, created_at, expires_at) VALUES ('t', ?, ?, '2099-01-01T00:00:00Z')", LOCAL_OWNER, AT);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
