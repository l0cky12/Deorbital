-- A bot's description: a short note for the person on what the bot does. It is never sent to the model.
-- The 2,000 character limit is checked by the bots module, which also covers export and import.
ALTER TABLE bots ADD COLUMN description TEXT NOT NULL DEFAULT '';
