-- Files attached to a user message. The file itself sits in the bot's workspace; this row records where
-- (a path relative to the workspace), so the transcript can list it and later prompts can name it. Deleting
-- a message deletes its rows. The files stay on disk, like the rest of the workspace.
CREATE TABLE message_attachments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  path       TEXT NOT NULL,
  size       INTEGER NOT NULL CHECK (size >= 0)
);
CREATE INDEX message_attachments_by_message ON message_attachments (message_id);
