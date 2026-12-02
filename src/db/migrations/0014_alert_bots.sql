-- The chat page's bell shows alerts, so each one names its bot, and the job it happened in when a job was running.
-- A failed job already shows from the jobs table, so the bell skips an alert whose job failed.
-- No foreign keys: a deleted bot or job leaves its alerts as history.
ALTER TABLE alerts ADD COLUMN bot_id TEXT;
ALTER TABLE alerts ADD COLUMN job_id INTEGER;
-- A cap alert's subject was already its bot. Older provider alerts named only the provider: they keep a NULL bot,
-- and the bell leaves them out. The bell never reads job alerts, so they are left as they are.
UPDATE alerts SET bot_id = subject_id WHERE kind = 'cap_reached';

-- The bell's "seen" time in the browser is the only read state, so the per-alert one goes.
DROP INDEX alerts_unread;
ALTER TABLE alerts DROP COLUMN read_at;
