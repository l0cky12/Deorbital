-- The activity log also records what the owner did outside any bot, such as pairing or revoking a laptop. Those
-- rows have no bot, so `bot_id` becomes nullable. SQLite cannot drop NOT NULL in place, so the table is rebuilt with
-- every row and id kept. A bot's activity is read by `bot_id`, so the owner's rows never show in it.
CREATE TABLE activity_log_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  bot_id     TEXT,
  kind       TEXT NOT NULL CHECK (kind IN ('action', 'approval')),
  action     TEXT NOT NULL,
  decision   TEXT CHECK (decision IN ('approved', 'denied')),
  detail     TEXT CHECK (detail IS NULL OR json_valid(detail)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Only approvals carry a decision, and every approval carries one.
  CHECK ((kind = 'approval') = (decision IS NOT NULL)),
  -- An approval is always about a bot's tool call.
  CHECK (kind = 'action' OR bot_id IS NOT NULL)
);

INSERT INTO activity_log_new (id, owner_id, bot_id, kind, action, decision, detail, created_at)
  SELECT id, owner_id, bot_id, kind, action, decision, detail, created_at FROM activity_log;
-- Carry the id counter over, so an id given out to a row since deleted is never given out again.
DELETE FROM sqlite_sequence WHERE name = 'activity_log_new';
INSERT INTO sqlite_sequence (name, seq) SELECT 'activity_log_new', seq FROM sqlite_sequence WHERE name = 'activity_log';
DROP TABLE activity_log;
ALTER TABLE activity_log_new RENAME TO activity_log;
CREATE INDEX activity_log_by_bot ON activity_log (owner_id, bot_id, id);
