-- One free-text "about me" per owner. The editor and the API are gone (#330), and nothing reads this table now.
-- Rows from before that stay in the database and are ignored. No row means nothing was written.
CREATE TABLE about_me (
  owner_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  text     TEXT NOT NULL CHECK (length(text) > 0)
);
