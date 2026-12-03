-- Turning a provider off (#179): it leaves the model picker and the new-bot form, and bots already on it keep running.
-- Every provider that exists stays on.
ALTER TABLE providers ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1));

-- The provider new bots start on, one row per owner. The foreign key means the default is always one of the owner's own
-- providers, and removing it removes the row (the vault then picks the oldest provider left).
CREATE TABLE provider_defaults (
  owner_id    TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  provider_id TEXT NOT NULL,
  FOREIGN KEY (provider_id, owner_id) REFERENCES providers (id, owner_id) ON DELETE CASCADE
);

-- An upgrade starts each owner's default on their oldest provider.
INSERT INTO provider_defaults (owner_id, provider_id)
SELECT owner_id, id FROM providers p
WHERE id = (SELECT id FROM providers WHERE owner_id = p.owner_id ORDER BY created_at, name LIMIT 1);
