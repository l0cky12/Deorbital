-- The schedule a job came from, for a due run and a Run now alike. NULL for every other job. No foreign key: a
-- deleted schedule leaves the jobs it added in the queue (see `remove` in src/scheduler/scheduler.ts).
ALTER TABLE jobs ADD COLUMN schedule_id TEXT;
-- Serves "is this schedule's run still in line" for the Schedules card without scanning finished history.
CREATE INDEX jobs_unfinished_by_schedule ON jobs (owner_id, bot_id, schedule_id)
  WHERE schedule_id IS NOT NULL AND status IN ('queued', 'running', 'awaiting_approval');
