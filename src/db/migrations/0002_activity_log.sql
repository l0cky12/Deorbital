-- Per-bot log of every action a bot took and every approval decision made on one.
-- Append-only by convention: rows are inserted, never updated.
-- `bot_id` has no foreign key because bots have no table yet. The bots migration can add one.
CREATE TABLE activity_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  bot_id     TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('action', 'approval')),
  action     TEXT NOT NULL,
  decision   TEXT CHECK (decision IN ('approved', 'denied')),
  detail     TEXT CHECK (detail IS NULL OR json_valid(detail)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Only approvals carry a decision, and every approval carries one.
  CHECK ((kind = 'approval') = (decision IS NOT NULL))
);

CREATE INDEX activity_log_by_bot ON activity_log (owner_id, bot_id, id);
