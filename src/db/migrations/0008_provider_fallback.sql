-- The provider and model an owner's bots fall back to when their own provider is exhausted. At most one per
-- owner. The composite foreign key means it can only name a provider from the same owner's vault. Unlike a
-- bot, a fallback is a preference: deleting its provider just clears it.
CREATE TABLE provider_fallbacks (
  owner_id    TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  provider_id TEXT NOT NULL,
  model       TEXT NOT NULL CHECK (length(model) > 0),
  FOREIGN KEY (provider_id, owner_id) REFERENCES providers (id, owner_id) ON DELETE CASCADE
);
