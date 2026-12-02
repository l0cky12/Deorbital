-- The schedule a job came from, for a due run and a Run now alike. NULL for every other job. No foreign key: a
-- deleted schedule leaves the jobs it added in the queue (see `remove` in src/scheduler/scheduler.ts).
ALTER TABLE jobs ADD COLUMN schedule_id TEXT;
-- Serves "is this schedule's run still in line" for the Schedules card without scanning finished history.
CREATE INDEX jobs_unfinished_by_schedule ON jobs (owner_id, bot_id, schedule_id)
  WHERE schedule_id IS NOT NULL AND status IN ('queued', 'running', 'awaiting_approval');
-- Jobs a schedule added before this column existed and that are still in line. Every job that was not handed over
-- came from a schedule then, so one is linked when exactly one of its bot's schedules has its prompt. A prompt two
-- schedules share stays unlinked rather than guessed.
UPDATE jobs SET schedule_id = (
  SELECT s.id FROM schedules s WHERE s.owner_id = jobs.owner_id AND s.bot_id = jobs.bot_id AND s.prompt = jobs.prompt
)
WHERE schedule_id IS NULL AND delegated_by IS NULL AND status IN ('queued', 'running', 'awaiting_approval')
  AND (SELECT count(*) FROM schedules s WHERE s.owner_id = jobs.owner_id AND s.bot_id = jobs.bot_id AND s.prompt = jobs.prompt) = 1;
