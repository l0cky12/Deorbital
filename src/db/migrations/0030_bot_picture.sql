-- A bot's picture, one row per bot that has one. No row is None: the page deals the bot a mark from its place in the list, as before.
-- A row is either a preset (a shape and a mark color) or an uploaded file, never both. `file` is a name inside the pictures folder
-- of the data directory, not a path. The lists are in src/bots/picture.ts (PICTURE_SHAPES, PICTURE_COLORS); the two must agree.
-- The mark color is separate from the chat color in bots.color.
CREATE TABLE bot_pictures (
  owner_id   TEXT NOT NULL REFERENCES users(id),
  bot_id     TEXT NOT NULL,
  shape      TEXT CHECK (shape IN ('round', 'square', 'hexagon', 'pentagon', 'drop', 'flower', 'pill', 'cloud', 'star', 'triangle', 'diamond', 'heart', 'octagon', 'shield')),
  mark_color TEXT CHECK (mark_color IN ('white', 'brown', 'red', 'orange', 'amber', 'yellow', 'green', 'teal', 'blue', 'violet', 'pink', 'grey')),
  file       TEXT CHECK (file IS NULL OR (length(file) <= 60 AND file NOT GLOB '*[^0-9a-f.pngweb-]*' AND (file GLOB '*.png' OR file GLOB '*.webp'))),
  PRIMARY KEY (bot_id),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE,
  CHECK ((file IS NULL AND shape IS NOT NULL AND mark_color IS NOT NULL) OR (file IS NOT NULL AND shape IS NULL AND mark_color IS NULL))
);
