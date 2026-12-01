-- A bot: who it is (name, instructions), what runs it (provider + model from the vault), and where it
-- works (its own workspace folder). The composite foreign key means a bot can only use a provider that
-- belongs to the same owner.
CREATE TABLE bots (
  id             TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL REFERENCES users(id),
  name           TEXT NOT NULL CHECK (length(name) > 0),
  instructions   TEXT NOT NULL,
  provider_id    TEXT NOT NULL,
  model          TEXT NOT NULL CHECK (length(model) > 0),
  workspace_path TEXT NOT NULL UNIQUE,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (owner_id, name),
  UNIQUE (id, owner_id),
  FOREIGN KEY (provider_id, owner_id) REFERENCES providers (id, owner_id)
);

-- The tools a bot may use. A set: one row per permitted tool. Per-tool rules (allow, approval, block)
-- belong to the approval gates and can become a column here.
CREATE TABLE bot_tools (
  owner_id TEXT NOT NULL REFERENCES users(id),
  bot_id   TEXT NOT NULL,
  tool     TEXT NOT NULL CHECK (length(tool) > 0),
  PRIMARY KEY (bot_id, tool),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);
