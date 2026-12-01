-- In-app failure alerts: one row per job failure or provider error.
-- Rows are inserted, then updated once when the owner reads them (`read_at`). Never deleted.
-- `subject_id` has no foreign key because jobs have no table yet. The jobs migration can add one.
CREATE TABLE alerts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  kind       TEXT NOT NULL CHECK (kind IN ('job_failed', 'provider_error')),
  subject_id TEXT NOT NULL,
  message    TEXT NOT NULL,
  detail     TEXT CHECK (detail IS NULL OR json_valid(detail)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  read_at    TEXT
);

CREATE INDEX alerts_by_owner ON alerts (owner_id, id);
-- Serves the unread badge without scanning an owner's read history.
CREATE INDEX alerts_unread ON alerts (owner_id) WHERE read_at IS NULL;
