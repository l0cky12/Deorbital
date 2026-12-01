-- Approval gates. `tool_rules` holds a bot's explicit rule per tool; a tool with no row falls back to a
-- default chosen in code from the tool's risk. `approvals` holds every request that needed a human.
-- `bot_id` has no foreign key because bots have no table on main yet. The bots migration can add one.
CREATE TABLE tool_rules (
  owner_id TEXT NOT NULL REFERENCES users(id),
  bot_id   TEXT NOT NULL,
  tool     TEXT NOT NULL CHECK (length(tool) > 0),
  rule     TEXT NOT NULL CHECK (rule IN ('allow', 'approval', 'block')),
  PRIMARY KEY (owner_id, bot_id, tool)
);

-- One row per request. A row starts `pending` and is decided once: approved or denied by a person, or
-- timed_out when nobody answered by `expires_at`. Only `approved` lets the action run. Never deleted.
CREATE TABLE approvals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  bot_id     TEXT NOT NULL,
  tool       TEXT NOT NULL CHECK (length(tool) > 0),
  summary    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'timed_out')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  -- Every decided row says when, and a pending row has not been decided.
  CHECK ((status = 'pending') = (decided_at IS NULL))
);

CREATE INDEX approvals_by_bot ON approvals (owner_id, bot_id, id);
-- Serves the expiry sweep and the pending list without scanning decided history.
CREATE INDEX approvals_pending ON approvals (owner_id, expires_at) WHERE status = 'pending';
