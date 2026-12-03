-- The sign-in a user holds for one remote MCP server: an access token and, if the server gave one, a refresh token.
-- Both are AES-256-GCM ciphertext, never plaintext, and each is sealed to its owner, its server URL and its kind, so a
-- stored value cannot be moved to another row. `server_url` is the one address the token may be sent to. The expiry is
-- not a secret and is kept in the clear so the settings page can say when a sign-in runs out.
CREATE TABLE mcp_tokens (
  owner_id       TEXT NOT NULL REFERENCES users(id),
  server_url     TEXT NOT NULL CHECK (length(server_url) > 0),
  access_secret  BLOB NOT NULL,
  refresh_secret BLOB,
  expires_at     TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (owner_id, server_url)
);
