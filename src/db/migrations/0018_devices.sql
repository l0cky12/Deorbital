-- A laptop the owner paired, so a bot can use its screen (see src/devices/devices.ts).
-- `platform` is whatever the laptop's client reported. It is shown to the owner and nothing reads it.
-- `secret` is the laptop's own key, sealed with the vault key and bound to the owner and the device. It is shown once,
-- to the laptop that claimed the pairing code, and never read back out by the API. It is encrypted, not hashed, because
-- the signed link checks each message's HMAC, which needs the raw key.
-- Revoking keeps the row, so the list still shows the laptop, and refuses its key from then on.
CREATE TABLE devices (
  id           TEXT PRIMARY KEY,
  owner_id     TEXT NOT NULL REFERENCES users(id),
  name         TEXT NOT NULL CHECK (trim(name, ' ' || char(9) || char(10) || char(13)) <> ''),
  platform     TEXT NOT NULL CHECK (trim(platform, ' ' || char(9) || char(10) || char(13)) <> ''),
  secret       BLOB NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at   TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at   TEXT,
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE INDEX devices_by_owner ON devices (owner_id, created_at);

-- A one-time code that pairs one laptop. Only the SHA-256 of the code (uppercase, no dash) is kept.
-- A code is live while it is unused, unexpired and has fewer than 5 wrong guesses charged to it. Starting a new code
-- deletes the owner's earlier ones, so at most one is live per owner.
CREATE TABLE pairing_codes (
  code_hash  TEXT PRIMARY KEY CHECK (length(code_hash) = 64),
  owner_id   TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  failures   INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  used_at    TEXT
);
