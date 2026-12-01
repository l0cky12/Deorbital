-- A job a bot handed to another bot. `delegated_by` is the id of the bot that asked, and `summary` is the
-- short result the helper returned to it. Both stay NULL for jobs a person or a schedule created.
ALTER TABLE jobs ADD COLUMN delegated_by TEXT;
ALTER TABLE jobs ADD COLUMN summary TEXT;
