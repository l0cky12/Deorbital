-- Every table except `users` must carry `owner_id TEXT NOT NULL REFERENCES users(id)`.
-- The migration runner rejects any migration that breaks this.
CREATE TABLE users (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Deorbital ships single-user: this is the one owner. Its id matches LOCAL_OWNER in owner.ts.
INSERT INTO users (id, name) VALUES ('local', 'Local user');
