-- Goal-first setup (#397). `setup_state` says where a bot is in its first-chat interview: 'pending' while the owner is being
-- interviewed, 'done' once they confirmed a draft, 'skipped' once they chose to write instructions by hand. The default is 'done',
-- so every bot that exists now, and any bot made without asking for the interview, never sees it.
ALTER TABLE bots ADD COLUMN setup_state TEXT NOT NULL DEFAULT 'done' CHECK (setup_state IN ('pending', 'done', 'skipped'));

-- The instructions a question proposes to save, when it is the "say it back" confirmation of an interview. NULL for every other question.
-- The text lives here so the server, not the page and not the model, is what writes it when the owner answers Save.
ALTER TABLE questions ADD COLUMN draft TEXT;
