-- rebuild-table: foreign keys off
-- A provider may now hold a key whatever its kind, and an OpenRouter provider may have none (#362). The old
-- CHECK tied the secret to the kind, so the table is rebuilt without it. `key_hint` is the last four characters of the
-- key, written when the key is stored, so a page can say which key is set without decrypting it. Keys stored before
-- this migration have no hint.
CREATE TABLE providers_new (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  name       TEXT NOT NULL CHECK (length(name) > 0),
  kind       TEXT NOT NULL CHECK (kind IN ('openrouter', 'claude_cli', 'codex_cli')),
  secret     BLOB,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  key_hint   TEXT CHECK (key_hint IS NULL OR (secret IS NOT NULL AND length(key_hint) <= 4)),
  UNIQUE (owner_id, name),
  -- Lets a child table use FOREIGN KEY (provider_id, owner_id) so a bot cannot use another owner's provider.
  UNIQUE (id, owner_id)
);
INSERT INTO providers_new (id, owner_id, name, kind, secret, created_at, enabled)
  SELECT id, owner_id, name, kind, secret, created_at, enabled FROM providers;
DROP TABLE providers;
ALTER TABLE providers_new RENAME TO providers;
