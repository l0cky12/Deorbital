-- The chat color a person gives a bot, one of the eight bot identity tokens of DESIGN.md. NULL is None: the page deals the bot a color
-- from its place in the list, as before. The list is in src/bots/bots.ts (BOT_COLORS); the two must agree.
ALTER TABLE bots ADD COLUMN color TEXT CHECK (color IN ('red', 'orange', 'yellow', 'green', 'teal', 'blue', 'violet', 'pink'));
