-- A trigger: a URL an outside service calls, and a prompt a bot runs when the call matches the trigger's filter
-- (see src/triggers/triggers.ts). The model is called only for a matching event.
-- `source` says how the call proves who sent it: 'github' (X-Hub-Signature-256) or 'webhook' (the signature the wake route uses).
-- `secret` is the shared secret, sealed with the vault key and bound to the owner and the trigger. It is shown once, when
-- the trigger is created, and never read back out by the API.
-- `filter` is JSON whose shape `source` decides (src/triggers/filter.ts). It is parsed again on every read.
-- `max_runs_per_hour`: matching events beyond it are dropped, not queued.
-- `last_result` is what the latest signed event did: 'run' (a job was queued), 'filtered' (it did not match), 'paused'
-- (the trigger was off) or 'limited' (over `max_runs_per_hour`).
CREATE TABLE triggers (
  id                TEXT PRIMARY KEY,
  owner_id          TEXT NOT NULL REFERENCES users(id),
  bot_id            TEXT NOT NULL,
  name              TEXT NOT NULL CHECK (trim(name, ' ' || char(9) || char(10) || char(13)) <> ''),
  source            TEXT NOT NULL CHECK (source IN ('webhook', 'github')),
  secret            BLOB NOT NULL,
  filter            TEXT NOT NULL CHECK (json_valid(filter)),
  prompt            TEXT NOT NULL CHECK (trim(prompt, ' ' || char(9) || char(10) || char(13)) <> ''),
  enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  max_runs_per_hour INTEGER NOT NULL DEFAULT 20 CHECK (max_runs_per_hour BETWEEN 1 AND 1000),
  last_event_at     TEXT,
  last_result       TEXT CHECK (last_result IS NULL OR last_result IN ('run', 'filtered', 'paused', 'limited')),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (id, owner_id),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);
CREATE INDEX triggers_by_bot ON triggers (owner_id, bot_id, created_at);

-- What a trigger received. It is the rate limit's count (`run` rows in the last hour) and the memory of what a GitHub
-- trigger has seen, which is every signed event, kept for the trigger's life. A webhook trigger has no id or hash, and
-- keeps only its runs of the last hour. GitHub's signature covers only the body, and the
-- delivery id and event type travel unsigned, so a GitHub event is remembered twice: by its X-GitHub-Delivery id and by the
-- SHA-256 of its raw body. The unique indexes make either one impossible to record twice, whatever the first one did.
CREATE TABLE trigger_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    TEXT NOT NULL REFERENCES users(id),
  trigger_id  TEXT NOT NULL,
  delivery_id TEXT CHECK (delivery_id IS NULL OR length(delivery_id) BETWEEN 1 AND 200),
  body_hash   TEXT CHECK (body_hash IS NULL OR length(body_hash) = 64),
  result      TEXT NOT NULL CHECK (result IN ('run', 'filtered', 'paused', 'limited')),
  at          TEXT NOT NULL,
  FOREIGN KEY (trigger_id, owner_id) REFERENCES triggers (id, owner_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX trigger_events_delivery ON trigger_events (trigger_id, delivery_id) WHERE delivery_id IS NOT NULL;
CREATE UNIQUE INDEX trigger_events_body ON trigger_events (trigger_id, body_hash) WHERE body_hash IS NOT NULL;
CREATE INDEX trigger_events_recent ON trigger_events (trigger_id, result, at);
