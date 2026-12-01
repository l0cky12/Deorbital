-- One row per provider credential a user adds to the vault. Bots (#6) pick from this table.
-- `secret` holds AES-256-GCM ciphertext, never plaintext. Only OpenRouter has a stored secret;
-- the CLI providers use their own login. The CHECKs make the other combinations unstorable.
CREATE TABLE providers (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  name       TEXT NOT NULL CHECK (length(name) > 0),
  kind       TEXT NOT NULL CHECK (kind IN ('openrouter', 'claude_cli', 'codex_cli')),
  secret     BLOB,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (owner_id, name),
  -- Lets a child table use FOREIGN KEY (provider_id, owner_id) so a bot cannot use another owner's provider.
  UNIQUE (id, owner_id),
  CHECK ((kind = 'openrouter') = (secret IS NOT NULL))
);
