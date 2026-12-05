-- rebuild-table: foreign keys off
-- A new provider kind, `acp`: any agent that speaks the Agent Client Protocol over stdio. One kind covers every such tool, so adding
-- one needs no migration. The row holds how to start it: `acp_command` and `acp_args` (a JSON list of strings), and optionally
-- `acp_key_env`, the name of the environment variable a stored API key is handed to. Only an `acp` row has them.
CREATE TABLE providers_new (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL REFERENCES users(id),
  name        TEXT NOT NULL CHECK (length(name) > 0),
  kind        TEXT NOT NULL CHECK (kind IN ('openrouter', 'claude_cli', 'codex_cli', 'acp')),
  secret      BLOB,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  key_hint    TEXT CHECK (key_hint IS NULL OR (secret IS NOT NULL AND length(key_hint) <= 4)),
  acp_command TEXT CHECK (acp_command IS NULL OR length(acp_command) BETWEEN 1 AND 1024),
  acp_args    TEXT CHECK (acp_args IS NULL OR json_valid(acp_args)),
  acp_key_env TEXT CHECK (acp_key_env IS NULL OR (acp_key_env GLOB '[A-Z]*' AND length(acp_key_env) <= 64)),
  UNIQUE (owner_id, name),
  -- Lets a child table use FOREIGN KEY (provider_id, owner_id) so a bot cannot use another owner's provider.
  UNIQUE (id, owner_id),
  CHECK ((kind = 'acp') = (acp_command IS NOT NULL AND acp_args IS NOT NULL)),
  CHECK (kind = 'acp' OR acp_key_env IS NULL)
);
INSERT INTO providers_new (id, owner_id, name, kind, secret, created_at, enabled, key_hint)
  SELECT id, owner_id, name, kind, secret, created_at, enabled, key_hint FROM providers;
DROP TABLE providers;
ALTER TABLE providers_new RENAME TO providers;
