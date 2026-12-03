-- The sign-in tokens an owner holds for one remote MCP server (#206). One row per owner and server URL.
-- `access_token` and `refresh_token` hold AES-256-GCM ciphertext, never plaintext, sealed to the owner and the URL so a
-- value cannot be moved to another owner or server. No list, export or log reads these columns; only the vault's
-- use-only calls do.
CREATE TABLE mcp_tokens (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL REFERENCES users(id),
  server_url    TEXT NOT NULL CHECK (length(server_url) > 0),
  access_token  BLOB NOT NULL,
  refresh_token BLOB,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (owner_id, server_url)
);
