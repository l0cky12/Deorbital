-- A conversation belongs to one bot. Messages are append-only and ordered by id. The composite keys keep
-- a conversation on its owner's bot and a message on its owner's conversation. Deleting a bot deletes its
-- conversations and their messages. The provider is not stored: each reply is built from the stored
-- messages, so a bot can switch provider or model between replies.
CREATE TABLE conversations (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  bot_id     TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (id, owner_id),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);
CREATE INDEX conversations_by_bot ON conversations (owner_id, bot_id, created_at);

CREATE TABLE messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id        TEXT NOT NULL REFERENCES users(id),
  conversation_id TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content         TEXT NOT NULL CHECK (length(content) > 0),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (conversation_id, owner_id) REFERENCES conversations (id, owner_id) ON DELETE CASCADE
);
CREATE INDEX messages_by_conversation ON messages (conversation_id, id);
