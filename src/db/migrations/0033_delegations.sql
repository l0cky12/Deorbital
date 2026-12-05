-- What a handed-over job needs beyond its row in `jobs`: who asked and in which chat (to tell them when it ends), how deep in a chain of
-- helpers it sits, which chain it belongs to (the spending cap counts a chain), and what it has spent so far.
-- `job_id` is the job's id, and the id a bot is given when it hands a task over. `parent_job_id` is the helper job that handed this one on,
-- null when a lead handed it over. `tree_id` is the same for every job one lead turn started, directly or through its helpers.
CREATE TABLE delegations (
  job_id               INTEGER PRIMARY KEY REFERENCES jobs(id),
  owner_id             TEXT NOT NULL REFERENCES users(id),
  lead_bot_id          TEXT NOT NULL,
  lead_conversation_id TEXT,
  parent_job_id        INTEGER REFERENCES jobs(id),
  tree_id              TEXT NOT NULL,
  depth                INTEGER NOT NULL CHECK (depth >= 1),
  input_tokens         INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens        INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_usd             REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0)
);

CREATE INDEX delegations_tree ON delegations (owner_id, tree_id);
CREATE INDEX delegations_parent ON delegations (parent_job_id) WHERE parent_job_id IS NOT NULL;
