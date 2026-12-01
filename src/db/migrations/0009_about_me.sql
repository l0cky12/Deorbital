-- One free-text "about me" per owner. It is added before the instructions of every bot that owner runs.
-- No row means nothing was written; saving empty text deletes the row.
CREATE TABLE about_me (
  owner_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  text     TEXT NOT NULL CHECK (length(text) > 0)
);
