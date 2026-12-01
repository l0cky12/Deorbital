-- What each bot's runs used, one row per answered message, as the provider reported it. Any of the three
-- numbers is NULL when the provider did not say (the Codex CLI reports none). Rows are never updated.
-- Deleting a bot deletes its usage, like its conversations.
CREATE TABLE usage (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id        TEXT NOT NULL REFERENCES users(id),
  bot_id          TEXT NOT NULL,
  conversation_id TEXT,
  input_tokens    INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens   INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  cost_usd        REAL CHECK (cost_usd IS NULL OR cost_usd >= 0),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);
CREATE INDEX usage_by_bot ON usage (owner_id, bot_id, created_at);

-- A bot's daily spend cap in US dollars. No row means no cap. When the day's reported cost reaches it, the
-- bot stops answering until the next day or until the cap is raised.
CREATE TABLE bot_caps (
  owner_id      TEXT NOT NULL REFERENCES users(id),
  bot_id        TEXT NOT NULL,
  daily_cap_usd REAL NOT NULL CHECK (daily_cap_usd > 0),
  PRIMARY KEY (bot_id),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);

-- A bot that hits its cap leaves an alert, with the bot's id as its subject. SQLite cannot change a CHECK in
-- place, so the alerts table is rebuilt with the new kind.
CREATE TABLE alerts_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  kind       TEXT NOT NULL CHECK (kind IN ('job_failed', 'provider_error', 'cap_reached')),
  subject_id TEXT NOT NULL,
  message    TEXT NOT NULL,
  detail     TEXT CHECK (detail IS NULL OR json_valid(detail)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  read_at    TEXT
);
INSERT INTO alerts_new (id, owner_id, kind, subject_id, message, detail, created_at, read_at)
  SELECT id, owner_id, kind, subject_id, message, detail, created_at, read_at FROM alerts;
DROP TABLE alerts;
ALTER TABLE alerts_new RENAME TO alerts;
CREATE INDEX alerts_by_owner ON alerts (owner_id, id);
CREATE INDEX alerts_unread ON alerts (owner_id) WHERE read_at IS NULL;
