import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { inTransaction } from "../db/transaction.ts";
import { open, seal } from "./crypto.ts";

export const PROVIDER_KINDS = ["openrouter", "claude_cli", "codex_cli"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];
export type ProviderId = string & { readonly __brand: "ProviderId" };

/** What callers may see. There is deliberately no secret field. */
export type Provider = { id: ProviderId; name: string; kind: ProviderKind; createdAt: string; /** False when the owner turned it off: it is not offered for new bots, and bots already on it keep running. */ enabled: boolean };

export type NewProvider = { name: string } & (
  | { kind: "openrouter"; apiKey: string }
  | { kind: "claude_cli" | "codex_cli" }
);

type Row = { id: string; name: string; kind: string; created_at: string; enabled: number };

function toProvider(row: Row): Provider {
  const kind = PROVIDER_KINDS.find((k) => k === row.kind);
  if (!kind) throw new Error(`provider ${row.id} has unknown kind "${row.kind}"`);
  return { id: row.id as ProviderId, name: row.name, kind, createdAt: row.created_at, enabled: row.enabled === 1 };
}

/** The context a secret is bound to, so a sealed value cannot be moved to another row or owner. */
const bind = (owner: OwnerId, id: string) => `${owner}:${id}`;

export function createVault(db: DatabaseSync, key: Buffer) {
  return {
    add(owner: OwnerId, input: NewProvider): Provider {
      const name = input.name.trim();
      if (name === "") throw new Error("provider name is required");
      if (input.kind === "openrouter" && input.apiKey === "") throw new Error("OpenRouter needs an API key");

      const id = randomUUID();
      const secret = input.kind === "openrouter" ? seal(key, bind(owner, id), input.apiKey) : null;
      db.prepare("INSERT INTO providers (id, owner_id, name, kind, secret) VALUES (?, ?, ?, ?, ?)").run(
        id,
        owner,
        name,
        input.kind,
        secret,
      );
      return toProvider(
        db.prepare("SELECT id, name, kind, created_at, enabled FROM providers WHERE id = ?").get(id) as Row,
      );
    },

    get(owner: OwnerId, id: ProviderId): Provider | undefined {
      const row = db
        .prepare("SELECT id, name, kind, created_at, enabled FROM providers WHERE owner_id = ? AND id = ?")
        .get(owner, id) as Row | undefined;
      return row && toProvider(row);
    },

    list(owner: OwnerId): Provider[] {
      const rows = db
        .prepare("SELECT id, name, kind, created_at, enabled FROM providers WHERE owner_id = ? ORDER BY created_at, name")
        .all(owner);
      return (rows as Row[]).map(toProvider);
    },

    /** Returns false if `owner` has no such provider. Fails if a bot still uses it. */
    remove(owner: OwnerId, id: ProviderId): boolean {
      return db.prepare("DELETE FROM providers WHERE owner_id = ? AND id = ?").run(owner, id).changes > 0;
    },

    /** Turn a provider on or off. Returns false if `owner` has no such provider. Which provider may be off is the caller's rule. */
    setEnabled(owner: OwnerId, id: ProviderId, enabled: boolean): boolean {
      return db.prepare("UPDATE providers SET enabled = ? WHERE owner_id = ? AND id = ?").run(enabled ? 1 : 0, owner, id).changes > 0;
    },

    /**
     * The provider new bots start on: the one the owner picked, else the oldest that is on. Undefined when none is on.
     * A picked provider that was turned off is skipped, so the answer is always a provider that is on.
     */
    defaultProviderId(owner: OwnerId): ProviderId | undefined {
      const row = db
        .prepare(
          `SELECT id FROM providers WHERE owner_id = ?1 AND enabled = 1
           ORDER BY id = (SELECT provider_id FROM provider_defaults WHERE owner_id = ?1) DESC, created_at, name LIMIT 1`,
        )
        .get(owner) as { id: string } | undefined;
      return row?.id as ProviderId | undefined;
    },

    /** Make `id` the default and turn it on, in one write. Returns false if `owner` has no such provider. */
    setDefaultProvider(owner: OwnerId, id: ProviderId): boolean {
      return inTransaction(db, () => {
        if (db.prepare("UPDATE providers SET enabled = 1 WHERE owner_id = ? AND id = ?").run(owner, id).changes === 0) return false;
        db.prepare("INSERT INTO provider_defaults (owner_id, provider_id) VALUES (?, ?) ON CONFLICT (owner_id) DO UPDATE SET provider_id = excluded.provider_id").run(owner, id);
        return true;
      });
    },

    /**
     * The only way to read a secret. The vault decrypts it and hands it to `fn`, which belongs to a
     * provider driver (an HTTP header or a child-process env). Code that builds prompts never gets it.
     */
    useSecret<T>(owner: OwnerId, id: ProviderId, fn: (secret: string) => T): T {
      const row = db.prepare("SELECT secret FROM providers WHERE owner_id = ? AND id = ?").get(owner, id) as
        | { secret: Uint8Array | null }
        | undefined;
      if (!row) throw new Error(`no provider ${id} for this owner`);
      if (!row.secret) throw new Error(`provider ${id} has no stored secret`);
      return fn(open(key, bind(owner, id), row.secret));
    },
  };
}

export type Vault = ReturnType<typeof createVault>;
