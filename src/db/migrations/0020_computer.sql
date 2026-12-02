-- The computer tool (src/tools/computer.ts): a bot looks at a paired laptop's screen and acts on it.

-- Which laptop a bot drives, and the limits on one run. A bot with no row has no laptop and the default limits.
-- `device_id` is null until the owner picks a laptop.
CREATE TABLE bot_computer (
  owner_id      TEXT NOT NULL REFERENCES users(id),
  bot_id        TEXT NOT NULL,
  device_id     TEXT REFERENCES devices(id),
  max_steps     INTEGER NOT NULL CHECK (max_steps BETWEEN 1 AND 200),
  max_minutes   INTEGER NOT NULL CHECK (max_minutes BETWEEN 1 AND 240),
  max_spend_usd REAL NOT NULL CHECK (max_spend_usd >= 0.01 AND max_spend_usd <= 100),
  PRIMARY KEY (bot_id),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);

-- A screenshot a laptop sent after an action. The activity log and the approval card point at it by id, so the owner
-- can see what the bot saw. `data` is the JPEG's bytes.
CREATE TABLE computer_screenshots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  bot_id     TEXT NOT NULL,
  mime       TEXT NOT NULL CHECK (mime = 'image/jpeg'),
  width      INTEGER NOT NULL CHECK (width > 0),
  height     INTEGER NOT NULL CHECK (height > 0),
  data       BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX computer_screenshots_by_owner ON computer_screenshots (owner_id, id);

-- What an approval card shows besides the summary, as JSON, or null. For the computer tool: the action, and the
-- screenshot it was proposed on.
ALTER TABLE approvals ADD COLUMN detail TEXT;
