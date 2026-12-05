-- The owner's speech-to-text choices. Which models are downloaded is not here: the speech folder on disk is the one record of
-- that. A model_id naming a model that is no longer on disk counts as none.
CREATE TABLE speech_prefs (
  owner_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  model_id TEXT NOT NULL CHECK (length(model_id) > 0)
);
