-- The last sequence number of the signed link to each laptop, one row per direction (see src/devices/link.ts).
-- `to-server` holds the highest number accepted from the laptop, so a replayed or held-back message is refused, also
-- after a restart. `to-laptop` holds the last number the server sent, so its numbers never repeat.
CREATE TABLE link_sequences (
  device_id TEXT NOT NULL REFERENCES devices(id),
  direction TEXT NOT NULL CHECK (direction IN ('to-server', 'to-laptop')),
  owner_id  TEXT NOT NULL REFERENCES users(id),
  last_seq  INTEGER NOT NULL CHECK (last_seq >= 0),
  PRIMARY KEY (device_id, direction)
);
