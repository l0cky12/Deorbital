-- The job queue: one row per task a user gives a bot. Rows are inserted, then moved through `status`.
-- Never deleted. `id` is the queue order, so the oldest queued job for a bot is the lowest id.
-- `bot_id` and `approval_id` have no foreign key because bots (#6) and approvals (#12) have no table on
-- main yet. A later migration can add them.
CREATE TABLE jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    TEXT NOT NULL REFERENCES users(id),
  bot_id      TEXT NOT NULL,
  prompt      TEXT NOT NULL CHECK (trim(prompt, ' ' || char(9) || char(10) || char(13)) <> ''),
  status      TEXT NOT NULL DEFAULT 'queued'
              CHECK (status IN ('queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled')),
  -- The most recent approval this job asked for. Set while `awaiting_approval`, kept after.
  approval_id INTEGER,
  -- Why a job failed, shown to the owner as written. Present exactly when `status` is `failed`.
  error       TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at  TEXT,
  finished_at TEXT,
  CHECK (status <> 'awaiting_approval' OR approval_id IS NOT NULL),
  CHECK ((status = 'failed') = (error IS NOT NULL)),
  -- A job that is waiting has not started. One that is running has.
  CHECK (status <> 'queued' OR started_at IS NULL),
  CHECK (status NOT IN ('running', 'awaiting_approval') OR started_at IS NOT NULL),
  -- Finished jobs say when. Unfinished ones have not.
  CHECK ((status IN ('succeeded', 'failed', 'cancelled')) = (finished_at IS NOT NULL))
);

-- A bot works on one job at a time. The database refuses a second active job, so no code path can allow it.
CREATE UNIQUE INDEX jobs_one_active_per_bot ON jobs (owner_id, bot_id)
  WHERE status IN ('running', 'awaiting_approval');
-- Serves "next job for this bot" without scanning finished history.
CREATE INDEX jobs_queued ON jobs (owner_id, bot_id, id) WHERE status = 'queued';
CREATE INDEX jobs_by_owner ON jobs (owner_id, id);
