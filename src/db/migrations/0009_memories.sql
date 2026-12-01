-- Durable per-bot memories: small plain entries a bot saves with its memory tool and its owner can view,
-- edit and delete. They are never put in a prompt by default. The bot looks them up on demand. Size caps
-- (per entry and per bot) are enforced in src/memory/memory.ts. Deleting a bot deletes its memories.
CREATE TABLE memories (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  bot_id     TEXT NOT NULL,
  content    TEXT NOT NULL CHECK (trim(content, ' ' || char(9) || char(10) || char(13)) <> ''),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);
CREATE INDEX memories_by_bot ON memories (owner_id, bot_id, id);

-- "This chat without memory": a conversation with memory_off = 1 is not offered the memory tool.
ALTER TABLE conversations ADD COLUMN memory_off INTEGER NOT NULL DEFAULT 0 CHECK (memory_off IN (0, 1));
