-- A reply the user stopped mid-stream is kept as far as it got, and flagged so the page can say so.
ALTER TABLE messages ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1));
