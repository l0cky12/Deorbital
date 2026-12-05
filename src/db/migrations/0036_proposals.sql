-- Self-improvement proposals (#399). A review run reads a bot's recent activity and proposes at most 3 changes. A proposal stays
-- 'pending', and changes nothing, until its owner accepts it from the bot panel. Only that accept writes anything outside this table.
-- kind 'instructions': `text` is the complete new instructions and `base` is the instructions it was written against, so an accept
-- after the owner edited them some other way is refused. kind 'routine': `text` is a suggestion only, and `base` is NULL.
CREATE TABLE proposals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  bot_id     TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('instructions', 'routine')),
  reason     TEXT NOT NULL,
  base       TEXT,
  text       TEXT NOT NULL CHECK (trim(text, ' ' || char(9) || char(10) || char(13)) <> ''),
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  decided_at TEXT,
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK ((kind = 'instructions') = (base IS NOT NULL)),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);
CREATE INDEX proposals_by_bot ON proposals (owner_id, bot_id, status, id);
