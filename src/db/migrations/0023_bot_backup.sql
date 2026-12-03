-- A bot's own backup model, tried before the owner's fallback when the bot's model runs out of retries. A bot with
-- no row has none. Like `provider_fallbacks` it is a preference: removing its provider clears it and keeps the bot,
-- and the composite keys mean it can only name a provider from the bot's own owner.
CREATE TABLE bot_backups (
  owner_id    TEXT NOT NULL REFERENCES users(id),
  bot_id      TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model       TEXT NOT NULL CHECK (length(model) > 0),
  PRIMARY KEY (bot_id),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (provider_id, owner_id) REFERENCES providers (id, owner_id) ON DELETE CASCADE
);
