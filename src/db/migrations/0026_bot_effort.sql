-- The reasoning effort a person picked for a bot, or NULL for the model's own default. `effort_seq` counts every change to it, so a save made
-- from a stale page can be refused. Switching the bot's model clears the effort and counts as a change.
ALTER TABLE bots ADD COLUMN effort TEXT;
ALTER TABLE bots ADD COLUMN effort_seq INTEGER NOT NULL DEFAULT 0;
