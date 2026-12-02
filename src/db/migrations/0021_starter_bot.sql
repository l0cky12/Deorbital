-- The first time an owner adds a provider, the app makes them a starter bot (src/bots/starter.ts). This row says
-- that has happened or been decided against, so a starter bot the owner deletes does not come back.
-- No row means the owner has not added a provider yet, or the starter could not be set up and may be tried again.
CREATE TABLE starter_bot_offered (
  owner_id   TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  offered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
