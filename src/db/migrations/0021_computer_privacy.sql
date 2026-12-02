-- Privacy limits for the computer tool (#107).

-- Screenshots are now sealed with the vault key (src/devices/screenshots.ts). Rows stored before this held plain JPEG
-- bytes, and SQL cannot seal them, so they are deleted. The activity entries that pointed at them say so.
DELETE FROM computer_screenshots;
CREATE INDEX computer_screenshots_by_age ON computer_screenshots (created_at);

-- The apps a bot may act in, as a JSON list of {"app", "title"?} (src/devices/actions.ts, AppRule). Empty allows none.
ALTER TABLE bot_computer ADD COLUMN allowed_apps TEXT NOT NULL DEFAULT '[]';

-- Secrets a bot can type on a laptop with `type_secret`, by name. `value` is sealed with the vault key. The model sees
-- only names; the value goes from here to the laptop and nowhere else.
CREATE TABLE computer_secrets (
  owner_id   TEXT NOT NULL REFERENCES users(id),
  name       TEXT NOT NULL,
  value      BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (owner_id, name)
);
