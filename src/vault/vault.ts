import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { open, seal } from "./crypto.ts";
import { createMcpTokens } from "./mcp-tokens.ts";

export const PROVIDER_KINDS = ["openrouter", "claude_cli", "codex_cli"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];
export type ProviderId = string & { readonly __brand: "ProviderId" };

/** What callers may see. There is deliberately no secret field. */
export type Provider = { id: ProviderId; name: string; kind: ProviderKind; createdAt: string };

export type NewProvider = { name: string } & (
  | { kind: "openrouter"; apiKey: string }
  | { kind: "claude_cli" | "codex_cli" }
);

type Row = { id: string; name: string; kind: string; created_at: string };

function toProvider(row: Row): Provider {
  const kind = PROVIDER_KINDS.find((k) => k === row.kind);
  if (!kind) throw new Error(`provider ${row.id} has unknown kind "${row.kind}"`);
  return { id: row.id as ProviderId, name: row.name, kind, createdAt: row.created_at };
}

/** The context a secret is bound to, so a sealed value cannot be moved to another row or owner. */
const bind = (owner: OwnerId, id: string) => `${owner}:${id}`;

export function createVault(db: DatabaseSync, key: Buffer) {
  return {
    /** Sign-in tokens for remote MCP servers, bound to the server URL they were issued for. */
    mcpTokens: createMcpTokens(db, key),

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
        db.prepare("SELECT id, name, kind, created_at FROM providers WHERE id = ?").get(id) as Row,
      );
    },

    get(owner: OwnerId, id: ProviderId): Provider | undefined {
      const row = db
        .prepare("SELECT id, name, kind, created_at FROM providers WHERE owner_id = ? AND id = ?")
        .get(owner, id) as Row | undefined;
      return row && toProvider(row);
    },

    list(owner: OwnerId): Provider[] {
      const rows = db
        .prepare("SELECT id, name, kind, created_at FROM providers WHERE owner_id = ? ORDER BY created_at, name")
        .all(owner);
      return (rows as Row[]).map(toProvider);
    },

    /** Returns false if `owner` has no such provider. Fails if a bot still uses it. */
    remove(owner: OwnerId, id: ProviderId): boolean {
      return db.prepare("DELETE FROM providers WHERE owner_id = ? AND id = ?").run(owner, id).changes > 0;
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
