-- Full-text index over memory notes (#390). External content: the text stays in `memories`, the index holds only
-- the terms, and the triggers below keep it in step with every insert, edit and delete (deleting a bot cascades
-- to its memories, which fires the delete trigger). owner_id and bot_id are read back from `memories`. The backfill
-- indexes every note already stored, whatever its length, so no existing note is touched or cut.
-- `rebuild` re-creates the whole index from `memories` if it ever drifts.
CREATE VIRTUAL TABLE memories_fts USING fts5(
  content,
  owner_id UNINDEXED,
  bot_id UNINDEXED,
  content = 'memories',
  content_rowid = 'id',
  tokenize = 'porter unicode61'
);

INSERT INTO memories_fts (memories_fts) VALUES ('rebuild');

CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts (rowid, content, owner_id, bot_id) VALUES (new.id, new.content, new.owner_id, new.bot_id);
END;

CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts (memories_fts, rowid, content, owner_id, bot_id) VALUES ('delete', old.id, old.content, old.owner_id, old.bot_id);
END;

CREATE TRIGGER memories_fts_update AFTER UPDATE OF content ON memories BEGIN
  INSERT INTO memories_fts (memories_fts, rowid, content, owner_id, bot_id) VALUES ('delete', old.id, old.content, old.owner_id, old.bot_id);
  INSERT INTO memories_fts (rowid, content, owner_id, bot_id) VALUES (new.id, new.content, new.owner_id, new.bot_id);
END;
