-- A conversation can be given a name and set aside. `title` NULL means "use the start of the first message".
-- `archived_at` NULL means the chat is in the normal list.
ALTER TABLE conversations ADD COLUMN title TEXT CHECK (title IS NULL OR length(title) BETWEEN 1 AND 200);
ALTER TABLE conversations ADD COLUMN archived_at TEXT;
