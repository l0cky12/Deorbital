-- A schedule: a prompt a bot receives on a cron timetable. When a schedule comes due, the scheduler adds a
-- job to the queue (0006_jobs.sql). The schedule itself never runs anything.
-- `next_run_at` is the one fact the scheduler acts on: the next moment the schedule is due, in UTC. It is
-- always set. The scheduler moves it forward in the same transaction that adds the job, so a crash cannot
-- lose a run or add one twice. A schedule that is due and was missed while the machine was off is run once
-- on the next tick, then moved to its next future time.
-- `cron` is five fields (minute hour day-of-month month day-of-week), read in the host's time zone.
CREATE TABLE schedules (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL REFERENCES users(id),
  bot_id      TEXT NOT NULL,
  cron        TEXT NOT NULL CHECK (length(cron) > 0),
  prompt      TEXT NOT NULL CHECK (trim(prompt, ' ' || char(9) || char(10) || char(13)) <> ''),
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  next_run_at TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (id, owner_id),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);

-- Serves "what is due" without reading disabled schedules.
CREATE INDEX schedules_due ON schedules (next_run_at) WHERE enabled = 1;
CREATE INDEX schedules_by_bot ON schedules (owner_id, bot_id, created_at);
