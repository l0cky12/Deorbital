-- A watch: a web page or API a bot checks on an interval. The check is one plain GET with no model call, and the
-- bot runs its prompt only when the page's text changed (see src/watches/watches.ts).
-- `content_hash` is the SHA-256 of the whole extracted text the last check saw, and `content_text` its first
-- characters, kept so a change can be described. A watch is only stored after a first check, so both are always set.
-- `next_check_at` is the one fact the ticker acts on. It moves forward when a check starts, so a crash loses one
-- check and a second ticker cannot start the same one. `failures` counts failed checks in a row.
-- `last_result` is what the latest check did: 'baseline' (the first look), 'unchanged', 'changed' (a run was
-- queued), 'filtered' (changed, but the must-contain text was missing) or 'failed' (`last_message` says why).
CREATE TABLE watches (
  id               TEXT PRIMARY KEY,
  owner_id         TEXT NOT NULL REFERENCES users(id),
  bot_id           TEXT NOT NULL,
  url              TEXT NOT NULL CHECK (length(url) > 0),
  interval_minutes INTEGER NOT NULL CHECK (interval_minutes >= 5),
  must_contain     TEXT CHECK (must_contain IS NULL OR length(must_contain) > 0),
  prompt           TEXT NOT NULL CHECK (trim(prompt, ' ' || char(9) || char(10) || char(13)) <> ''),
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  content_hash     TEXT NOT NULL,
  content_text     TEXT NOT NULL,
  next_check_at    TEXT NOT NULL,
  failures         INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_checked_at  TEXT NOT NULL,
  last_result      TEXT NOT NULL CHECK (last_result IN ('baseline', 'unchanged', 'changed', 'filtered', 'failed')),
  last_message     TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (id, owner_id),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);

-- Serves "what is due" without reading paused watches.
CREATE INDEX watches_due ON watches (next_check_at) WHERE enabled = 1;
CREATE INDEX watches_by_bot ON watches (owner_id, bot_id, created_at);

-- A watch that fails three checks in a row turns itself off and leaves an alert for the bell, with the watch's id as
-- its subject. SQLite cannot change a CHECK in place, so the alerts table is rebuilt with the new kind.
CREATE TABLE alerts_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  kind       TEXT NOT NULL CHECK (kind IN ('job_failed', 'provider_error', 'cap_reached', 'watch_off')),
  subject_id TEXT NOT NULL,
  message    TEXT NOT NULL,
  detail     TEXT CHECK (detail IS NULL OR json_valid(detail)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  bot_id     TEXT,
  job_id     INTEGER
);
INSERT INTO alerts_new (id, owner_id, kind, subject_id, message, detail, created_at, bot_id, job_id)
  SELECT id, owner_id, kind, subject_id, message, detail, created_at, bot_id, job_id FROM alerts;
DROP TABLE alerts;
ALTER TABLE alerts_new RENAME TO alerts;
CREATE INDEX alerts_by_owner ON alerts (owner_id, id);
