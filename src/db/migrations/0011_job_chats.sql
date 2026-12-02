-- The chat a job runs in. The worker opens one chat per job when it first starts the job and links it here, so
-- a job run again after a restart answers the message it already posted instead of posting it twice.
-- `title` is the name that chat gets, set by whatever added the job (a schedule names it after itself). NULL
-- for a job that has no chat yet, and for handed-over jobs, which never get one. No foreign key: a chat the
-- owner deletes leaves the job's history alone.
ALTER TABLE jobs ADD COLUMN conversation_id TEXT;
ALTER TABLE jobs ADD COLUMN title TEXT;
