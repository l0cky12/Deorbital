-- Sign-in. The owner's password, as a self-describing scrypt string (see src/auth/password.ts), never the password.
CREATE TABLE owner_passwords (
  owner_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  hash     TEXT NOT NULL,
  set_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- A signed-in browser. The cookie holds a random token; only its sha256 is kept, so a copy of the database
-- cannot be used to sign in. Times are ISO strings, which compare in time order.
CREATE TABLE sessions (
  token_hash TEXT NOT NULL PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX sessions_owner ON sessions(owner_id);
