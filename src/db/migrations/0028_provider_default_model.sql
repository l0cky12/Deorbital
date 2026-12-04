-- The model a provider starts a new bot on, one row per owner and provider (#166). It is stored as typed, so it stays when
-- the model is later hidden. No row means no default, which is how every provider starts. Removing a provider removes its row.
CREATE TABLE provider_default_models (
  owner_id    TEXT NOT NULL REFERENCES users(id),
  provider_id TEXT NOT NULL,
  model       TEXT NOT NULL CHECK (model <> '' AND length(model) <= 200),
  PRIMARY KEY (owner_id, provider_id),
  FOREIGN KEY (provider_id, owner_id) REFERENCES providers (id, owner_id) ON DELETE CASCADE
);
