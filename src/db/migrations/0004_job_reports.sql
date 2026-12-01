-- End-of-job reports: one row per job, with four required sections.
-- A section may say "None", but it may not be empty. Rows are inserted, never updated or deleted.
-- `job_id` has no foreign key because jobs have no table yet. The jobs migration can add one.
CREATE TABLE job_reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    TEXT NOT NULL REFERENCES users(id),
  job_id      TEXT NOT NULL,
  done        TEXT NOT NULL CHECK (trim(done, ' ' || char(9) || char(10) || char(13)) <> ''),
  tests_run   TEXT NOT NULL CHECK (trim(tests_run, ' ' || char(9) || char(10) || char(13)) <> ''),
  not_checked TEXT NOT NULL CHECK (trim(not_checked, ' ' || char(9) || char(10) || char(13)) <> ''),
  next        TEXT NOT NULL CHECK (trim(next, ' ' || char(9) || char(10) || char(13)) <> ''),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- A job ends once, so it has one report.
  UNIQUE (owner_id, job_id)
);

CREATE INDEX job_reports_by_owner ON job_reports (owner_id, id);
