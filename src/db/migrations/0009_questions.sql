-- Questions a bot asks its owner mid-run (the `ask_user` tool). One row per question. A row starts
-- `pending` and is decided once: `answered` by a person with one of its options, `timed_out` when nobody
-- answered by `expires_at`, or `cancelled` when the run that asked stopped waiting. Never deleted.
-- `bot_id` has no foreign key for the same reason `approvals` has none.
CREATE TABLE questions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  bot_id     TEXT NOT NULL,
  question   TEXT NOT NULL CHECK (length(question) > 0),
  options    TEXT NOT NULL CHECK (json_valid(options) AND json_type(options) = 'array'),
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'timed_out', 'cancelled')),
  answer     TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK ((status = 'answered') = (answer IS NOT NULL))
);

CREATE INDEX questions_by_bot ON questions (owner_id, bot_id, id);
-- Serves the expiry sweep and the pending list without scanning decided history.
CREATE INDEX questions_pending ON questions (owner_id, expires_at) WHERE status = 'pending';
