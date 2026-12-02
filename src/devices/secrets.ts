import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { open, seal } from "../vault/crypto.ts";
import { ACTION_LIMITS, SECRET_NAME } from "./actions.ts";

/** The caller sent a bad name or value. The message can be shown. */
export class InvalidSecret extends Error {}

const bind = (owner: OwnerId, name: string): string => `${owner}:computer-secret:${name}`;

/**
 * Secrets a bot can type on a laptop with `type_secret`. Callers see names only. The value is read once, after the
 * owner approved, for the message to the laptop.
 */
export function createComputerSecrets(db: DatabaseSync, key: Buffer) {
  return {
    names(owner: OwnerId): string[] {
      return (db.prepare("SELECT name FROM computer_secrets WHERE owner_id = ? ORDER BY name").all(owner) as { name: string }[]).map((r) => r.name);
    },

    has(owner: OwnerId, name: string): boolean {
      return db.prepare("SELECT 1 FROM computer_secrets WHERE owner_id = ? AND name = ?").get(owner, name) !== undefined;
    },

    /** Stores the secret, replacing one of the same name. */
    set(owner: OwnerId, name: string, value: string): void {
      if (!SECRET_NAME.test(name)) throw new InvalidSecret("a name is 1 to 60 letters, digits, spaces, dots, dashes or underscores, starting with a letter or digit");
      if (value === "" || value.length > ACTION_LIMITS.textChars) throw new InvalidSecret(`a value is 1 to ${ACTION_LIMITS.textChars} characters`);
      db.prepare(
        `INSERT INTO computer_secrets (owner_id, name, value) VALUES (?, ?, ?)
         ON CONFLICT (owner_id, name) DO UPDATE SET value = excluded.value, created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      ).run(owner, name, seal(key, bind(owner, name), value));
    },

    /** Returns false when the owner has no such secret. */
    remove(owner: OwnerId, name: string): boolean {
      return db.prepare("DELETE FROM computer_secrets WHERE owner_id = ? AND name = ?").run(owner, name).changes > 0;
    },

    /** The secret's value, or undefined when it is gone. Only the computer tool's run, after approval, calls this. */
    reveal(owner: OwnerId, name: string): string | undefined {
      const row = db.prepare("SELECT value FROM computer_secrets WHERE owner_id = ? AND name = ?").get(owner, name) as { value: Uint8Array } | undefined;
      return row && open(key, bind(owner, name), row.value);
    },
  };
}

export type ComputerSecrets = ReturnType<typeof createComputerSecrets>;
