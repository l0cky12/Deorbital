-- Which of a provider's models the owner wants shown in the model picker and the bot form. One JSON row per owner and
-- provider, not one row per model, because "Hide all" must also cover models the provider adds later. No row means the
-- provider's defaults.
CREATE TABLE provider_model_prefs (
  owner_id    TEXT NOT NULL REFERENCES users(id),
  provider_id TEXT NOT NULL,
  prefs       TEXT NOT NULL,
  PRIMARY KEY (owner_id, provider_id),
  FOREIGN KEY (provider_id, owner_id) REFERENCES providers (id, owner_id) ON DELETE CASCADE
);
