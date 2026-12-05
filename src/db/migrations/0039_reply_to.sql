-- A chat can answer several messages at once, so replies can finish out of order. `reply_to` names the message a
-- reply answers, and a chat reads back as each message followed by its reply. Older replies have none and keep their place.
ALTER TABLE messages ADD COLUMN reply_to INTEGER REFERENCES messages(id) ON DELETE CASCADE;
