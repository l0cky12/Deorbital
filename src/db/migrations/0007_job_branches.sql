-- The git side of a coding job: its branch, its worktree, and its pull request. One row per job.
-- `job_id` has no foreign key because the jobs table (#8) is not in this history. It is the queue's job id,
-- and a later migration can add the key. `state` is explicit, and the CHECKs tie it to the facts it implies.
CREATE TABLE job_branches (
  owner_id      TEXT NOT NULL REFERENCES users(id),
  job_id        TEXT NOT NULL CHECK (length(job_id) > 0),
  bot_id        TEXT NOT NULL,
  repo          TEXT NOT NULL CHECK (length(repo) > 0),
  base_branch   TEXT NOT NULL CHECK (length(base_branch) > 0),
  -- The commit the branch started from. "Did the job change anything" means commits past this.
  base_sha      TEXT NOT NULL CHECK (length(base_sha) > 0),
  branch        TEXT NOT NULL CHECK (length(branch) > 0),
  worktree_path TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL CHECK (length(title) > 0),
  -- prepared: worktree exists, nothing published. empty: the job changed nothing. pushed: branch is on the
  -- remote. pr_open / merged / closed: a pull request exists and is in that state.
  state         TEXT NOT NULL DEFAULT 'prepared'
                CHECK (state IN ('prepared', 'empty', 'pushed', 'pr_open', 'merged', 'closed')),
  pr_url        TEXT,
  pushed_at     TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (owner_id, job_id),
  CHECK ((state IN ('pr_open', 'merged', 'closed')) = (pr_url IS NOT NULL)),
  CHECK ((state IN ('pushed', 'pr_open', 'merged', 'closed')) = (pushed_at IS NOT NULL)),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);
