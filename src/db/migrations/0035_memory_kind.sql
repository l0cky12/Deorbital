-- What a memory note is: 'note' is what a bot or its owner saved on purpose, 'lesson' is a reason the owner gave when they
-- denied an approval request (#399). A lesson is an ordinary note in every other way: the Memories page lists it, the owner can
-- edit or delete it, and a new chat recalls it. The kind only labels it. Nothing reads it to decide what a bot may do.
ALTER TABLE memories ADD COLUMN kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('note', 'lesson'));
