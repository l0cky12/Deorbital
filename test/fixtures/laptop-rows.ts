import type { DatabaseSync } from "node:sqlite";

/** The tables an earlier version wrote for paired laptops. Their schema and rows stay; nothing reads or writes them now. */
export const LAPTOP_TABLES = ["devices", "pairing_codes", "bot_computer", "computer_screenshots", "computer_secrets"] as const;

/** Stores what a paired laptop left behind in an earlier version, with `botId` holding the computer grant and its settings. */
export function storeLaptopRows(db: DatabaseSync, owner: string, botId: string): void {
  db.prepare("INSERT INTO devices (id, owner_id, name, platform, secret, created_at) VALUES ('laptop-1', ?, 'Work laptop', 'Linux X11', x'0102', '2026-11-01T10:00:00Z')").run(owner);
  db.prepare("INSERT INTO pairing_codes (code_hash, owner_id, created_at, expires_at) VALUES (?, ?, '2026-11-01T10:00:00Z', '2026-11-01T10:10:00Z')").run("a".repeat(64), owner);
  db.prepare("INSERT INTO bot_tools (owner_id, bot_id, tool) VALUES (?, ?, 'computer')").run(owner, botId);
  db.prepare(
    "INSERT INTO bot_computer (owner_id, bot_id, device_id, max_steps, max_minutes, max_spend_usd, allowed_apps) VALUES (?, ?, 'laptop-1', 77, 33, 1.5, '[{\"app\":\"firefox\"}]')",
  ).run(owner, botId);
  db.prepare("INSERT INTO computer_screenshots (owner_id, bot_id, mime, width, height, data, created_at) VALUES (?, ?, 'image/jpeg', 1280, 800, x'ffd8', '2026-11-01T10:05:00Z')").run(owner, botId);
  db.prepare("INSERT INTO computer_secrets (owner_id, name, value, created_at) VALUES (?, 'bank login', x'0304', '2026-11-01T10:00:00Z')").run(owner);
  db.prepare(
    "INSERT INTO activity_log (owner_id, bot_id, kind, action, detail) VALUES (?, ?, 'action', 'computer', '{\"summary\":\"Click at 10, 20\",\"outcome\":\"ran\",\"screenshotId\":1}')",
  ).run(owner, botId);
}

/** Every laptop row, and the bots' stored grants and laptop activity, as plain objects to compare before and after. */
export function laptopRows(db: DatabaseSync): Record<string, unknown[]> {
  const all = (sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
  return {
    ...Object.fromEntries(LAPTOP_TABLES.map((t) => [t, all(`SELECT * FROM ${t} ORDER BY rowid`)])),
    computer_grants: all("SELECT owner_id, bot_id, tool FROM bot_tools WHERE tool = 'computer' ORDER BY rowid"),
    computer_activity: all("SELECT id, bot_id, action, detail FROM activity_log WHERE action = 'computer' ORDER BY id"),
  };
}
