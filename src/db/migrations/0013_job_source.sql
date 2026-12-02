-- Where a job came from: 'schedule' or 'handoff'. It decides how the job's tool calls are approved, so it is
-- stored when the job is added and never read from the prompt. The default is the strict source, so a row
-- written without one asks for every tool. No CHECK on the names: the app reads a name it does not know as
-- 'handoff', and a new source needs no table rebuild.
ALTER TABLE jobs ADD COLUMN source TEXT NOT NULL DEFAULT 'handoff';
-- Until now every job nobody handed over came from a schedule.
UPDATE jobs SET source = 'schedule' WHERE delegated_by IS NULL;
