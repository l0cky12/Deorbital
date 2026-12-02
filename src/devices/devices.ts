import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { recordOwnerAction } from "../activity/log.ts";
import type { OwnerId } from "../db/owner.ts";
import { inTransaction } from "../db/transaction.ts";
import { open, seal } from "../vault/crypto.ts";

export type DeviceId = string & { readonly __brand: "DeviceId" };

/** A paired laptop. Revoking it keeps the record and refuses its key. */
export type Device = {
  id: DeviceId;
  name: string;
  /** What the laptop's client reported, for the owner to read. */
  platform: string;
  createdAt: string;
  lastSeenAt: string | null;
} & ({ status: "active"; revokedAt: null } | { status: "revoked"; revokedAt: string });

/** A name or platform the owner or the laptop sent is blank, too long, or holds control characters. */
export class InvalidDevice extends Error {}

/** The RFC 8628 user-code alphabet: consonants only, so a code spells no word and reads off a screen without doubt. */
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const CODE_LETTERS = 8;
export const PAIRING_MS = 10 * 60_000;
export const MAX_GUESSES = 5;
const MAX_NAME = 80;
const MAX_PLATFORM = 40;

type Row = {
  id: string;
  owner_id: string;
  name: string;
  platform: string;
  status: "active" | "revoked";
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
};

/** Every column but the sealed key, which only `credentials` reads. */
const COLUMNS = "id, owner_id, name, platform, status, created_at, last_seen_at, revoked_at";

const toDevice = (r: Row): Device => {
  const base = { id: r.id as DeviceId, name: r.name, platform: r.platform, createdAt: r.created_at, lastSeenAt: r.last_seen_at };
  return r.status === "active" ? { ...base, status: "active", revokedAt: null } : { ...base, status: "revoked", revokedAt: r.revoked_at! };
};

/** Binds a sealed key to its owner and device, so it cannot be moved to another row. */
const bind = (owner: string, id: string) => `device:${owner}:${id}`;

const hashCode = (code: string): string => createHash("sha256").update(code.toUpperCase().replace(/[\s-]/g, "")).digest("hex");

const LIVE = `used_at IS NULL AND expires_at > :now AND failures < ${MAX_GUESSES}`;

/** A laptop's name and platform, trimmed. Throws InvalidDevice when either is blank, too long, or holds control characters. */
export function deviceInput(input: { name: string; platform: string }): { name: string; platform: string } {
  return { name: cleanText(input.name, "name", MAX_NAME), platform: cleanText(input.platform, "platform", MAX_PLATFORM) };
}

function cleanText(value: string, what: string, max: number): string {
  const text = value.trim();
  if (text === "") throw new InvalidDevice(`the ${what} is empty`);
  if (text.length > max) throw new InvalidDevice(`a ${what} is at most ${max} characters`);
  if (/\p{Cc}/u.test(text)) throw new InvalidDevice(`a ${what} cannot hold control characters`);
  return text;
}

/**
 * The owner's paired laptops and the one-time codes that pair them. Knows nothing of HTTP.
 *
 * - A pairing code is 8 letters, works once, for 10 minutes. A wrong guess names no owner, so it is charged to every
 *   live code, and the 5th kills them.
 * - Claiming a code makes a device with its own key. The key is returned once, then only `credentials` reads it.
 * - Revoking is immediate: `credentials` refuses the device, and `onRevoke` listeners hear of it so they can close what
 *   the device still has open.
 */
export function createDevices(db: DatabaseSync, deps: { key: Buffer; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  const revokeListeners = new Set<(id: DeviceId, owner: OwnerId) => void>();

  const get = (owner: OwnerId, id: DeviceId): Device | undefined => {
    const r = db.prepare(`SELECT ${COLUMNS} FROM devices WHERE owner_id = ? AND id = ?`).get(owner, id) as Row | undefined;
    return r && toDevice(r);
  };

  return {
    /** A new code for `owner`, shown as `XXXX-XXXX`. Any earlier code of theirs stops working. */
    startPairing(owner: OwnerId): { code: string; expiresInSeconds: number } {
      const letters = Array.from({ length: CODE_LETTERS }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
      const code = `${letters.slice(0, 4)}-${letters.slice(4)}`;
      inTransaction(db, () => {
        const at = now(); // read once the write lock is held, so a wait for it cannot shorten the code's life
        db.prepare(`DELETE FROM pairing_codes WHERE owner_id = :owner OR NOT (${LIVE})`).run({ owner, now: at.toISOString() });
        db.prepare("INSERT INTO pairing_codes (code_hash, owner_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
          hashCode(code),
          owner,
          at.toISOString(),
          new Date(at.getTime() + PAIRING_MS).toISOString(),
        );
      });
      return { code, expiresInSeconds: PAIRING_MS / 1000 };
    },

    /**
     * Pair a laptop with a live code, or answer "invalid" for a code that is wrong, used, expired or dead. Throws
     * InvalidDevice for a bad name or platform before the code is looked at, so a client's mistake does not use it up.
     */
    claim(input: { code: string; name: string; platform: string }): { device: Device; secret: string } | "invalid" {
      const { name, platform } = deviceInput(input);
      return inTransaction(db, () => {
        const at = now().toISOString(); // read once the write lock is held, so a wait for it cannot let an expired code through
        const hit = db.prepare(`UPDATE pairing_codes SET used_at = :now WHERE code_hash = :hash AND ${LIVE} RETURNING owner_id`).get({ now: at, hash: hashCode(input.code) }) as
          | { owner_id: OwnerId }
          | undefined;
        if (!hit) {
          db.prepare(`UPDATE pairing_codes SET failures = failures + 1 WHERE ${LIVE}`).run({ now: at });
          return "invalid";
        }
        const owner = hit.owner_id;
        const id = randomUUID();
        const secret = randomBytes(32).toString("base64url");
        const r = db
          .prepare(`INSERT INTO devices (id, owner_id, name, platform, secret, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`)
          .get(id, owner, name, platform, seal(deps.key, bind(owner, id), secret), at, at) as Row;
        recordOwnerAction(db, { ownerId: owner, action: "device_paired", detail: { deviceId: id, name, platform, summary: `Paired the laptop "${name}" (${platform}).` } });
        return { device: toDevice(r), secret };
      });
    },

    /** The owner's laptops, revoked ones too, oldest first. */
    list(owner: OwnerId): Device[] {
      return (db.prepare(`SELECT ${COLUMNS} FROM devices WHERE owner_id = ? ORDER BY created_at, id`).all(owner) as Row[]).map(toDevice);
    },

    /** Undefined if the owner has no such device. Throws InvalidDevice for a bad name. */
    rename(owner: OwnerId, id: DeviceId, name: string): Device | undefined {
      const r = db.prepare(`UPDATE devices SET name = ? WHERE owner_id = ? AND id = ? RETURNING ${COLUMNS}`).get(cleanText(name, "name", MAX_NAME), owner, id) as Row | undefined;
      return r && toDevice(r);
    },

    /** Cut a laptop off. Undefined if the owner has no such device. Revoking one already revoked changes nothing. */
    revoke(owner: OwnerId, id: DeviceId): Device | undefined {
      const revoked = inTransaction(db, () => {
        const r = db
          .prepare(`UPDATE devices SET status = 'revoked', revoked_at = ? WHERE owner_id = ? AND id = ? AND status = 'active' RETURNING ${COLUMNS}`)
          .get(now().toISOString(), owner, id) as Row | undefined;
        if (r) recordOwnerAction(db, { ownerId: owner, action: "device_revoked", detail: { deviceId: id, name: r.name, summary: `Revoked the laptop "${r.name}". It can no longer connect.` } });
        return r && toDevice(r);
      });
      if (!revoked) return get(owner, id);
      for (const listener of revokeListeners) {
        try {
          listener(id, owner);
        } catch (err) {
          console.error(`Deorbital: a listener failed on revoking device ${id}:`, err);
        }
      }
      return revoked;
    },

    /** What the signed link needs, for any owner: whose device it is and its key. Undefined for an unknown or revoked device. */
    credentials(id: string): { owner: OwnerId; secret: string } | undefined {
      const r = db.prepare("SELECT owner_id, secret FROM devices WHERE id = ? AND status = 'active'").get(id) as { owner_id: string; secret: Uint8Array } | undefined;
      return r && { owner: r.owner_id as OwnerId, secret: open(deps.key, bind(r.owner_id, id), r.secret) };
    },

    /** Note that an active laptop was just heard from. */
    seen(id: DeviceId): void {
      db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ? AND status = 'active'").run(now().toISOString(), id);
    },

    /** Hear of each revoke after it is saved, to close what the device still has open. Returns the unsubscribe. */
    onRevoke(listener: (id: DeviceId, owner: OwnerId) => void): () => void {
      revokeListeners.add(listener);
      return () => void revokeListeners.delete(listener);
    },
  };
}

export type Devices = ReturnType<typeof createDevices>;
