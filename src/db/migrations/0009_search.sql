-- Full-text index over message bodies. One row per message, keyed by the message id, so the triggers below
-- keep it in step with every insert, edit and delete (a deleted bot or conversation cascades to its messages,
-- which fires the delete trigger). The other columns are stored, not indexed: they let a search stay on its
-- owner's rows and name the conversation without a join back to messages. The backfill indexes what already
-- exists. `npm run reindex` rebuilds the whole index from the messages table.
CREATE VIRTUAL TABLE message_search USING fts5(
  body,
  owner_id UNINDEXED,
  conversation_id UNINDEXED,
  tokenize = 'unicode61'
);

INSERT INTO message_search (rowid, body, owner_id, conversation_id)
  SELECT id, content, owner_id, conversation_id FROM messages;

CREATE TRIGGER message_search_insert AFTER INSERT ON messages BEGIN
  INSERT INTO message_search (rowid, body, owner_id, conversation_id) VALUES (new.id, new.content, new.owner_id, new.conversation_id);
END;

CREATE TRIGGER message_search_update AFTER UPDATE OF content ON messages BEGIN
  UPDATE message_search SET body = new.content WHERE rowid = new.id;
END;

CREATE TRIGGER message_search_delete AFTER DELETE ON messages BEGIN
  DELETE FROM message_search WHERE rowid = old.id;
END;
