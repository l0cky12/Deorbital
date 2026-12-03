-- Whether a provider shows in the model picker and the new-bot form. Off hides it; bots already on it keep running.
-- Existing providers stay on.
ALTER TABLE providers ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1));

-- The provider new bots start on, when the owner has picked one. No row means the oldest provider that is on, which
-- is what an install from before this table has. Like a fallback it is a preference: deleting its provider clears it.
CREATE TABLE provider_defaults (
  owner_id    TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  provider_id TEXT NOT NULL,
  FOREIGN KEY (provider_id, owner_id) REFERENCES providers (id, owner_id) ON DELETE CASCADE
);
