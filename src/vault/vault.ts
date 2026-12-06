import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { inTransaction } from "../db/transaction.ts";
import { open, seal } from "./crypto.ts";

export const PROVIDER_KINDS = ["openrouter", "claude_cli", "codex_cli", "acp"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];
export type ProviderId = string & { readonly __brand: "ProviderId" };

/**
 * How to start an agent that speaks the Agent Client Protocol: the command and its arguments, run without a shell.
 * `keyEnv` names the environment variable a stored API key is handed to, or is null when the agent signs in on its own.
 */
export type AcpLaunch = { command: string; args: string[]; keyEnv: string | null };

/** What callers may see. There is deliberately no secret field. `acp` is set for an `acp` provider and null for every other kind. */
export type Provider = { id: ProviderId; name: string; kind: ProviderKind; createdAt: string; acp: AcpLaunch | null };

export type NewProvider = { name: string } & (
  | { kind: "openrouter"; apiKey: string }
  | { kind: "claude_cli" | "codex_cli" }
  | { kind: "acp"; acp: AcpLaunch }
);

/** Whether a provider is offered to new bots, whether it is the one they start on, and the model a new bot on it starts with (null when none is chosen). */
export type ProviderState = { enabled: boolean; isDefault: boolean; defaultModel: string | null };

/** Thrown when the default provider is asked to turn off: new bots need somewhere to start. */
export class ProviderIsDefault extends Error {}

type Row = { id: string; name: string; kind: string; created_at: string; acp_command: string | null; acp_args: string | null; acp_key_env: string | null };

const COLUMNS = "id, name, kind, created_at, acp_command, acp_args, acp_key_env";

function toProvider(row: Row): Provider {
  const kind = PROVIDER_KINDS.find((k) => k === row.kind);
  if (!kind) throw new Error(`provider ${row.id} has unknown kind "${row.kind}"`);
  const args: unknown = row.acp_args === null ? [] : JSON.parse(row.acp_args);
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) throw new Error(`provider ${row.id} has unreadable ACP arguments`);
  const acp = row.acp_command === null ? null : { command: row.acp_command, args: args as string[], keyEnv: row.acp_key_env };
  return { id: row.id as ProviderId, name: row.name, kind, createdAt: row.created_at, acp };
}

/** The last four characters of a key, so a page can say which key is set. A key too short to show them safely has no hint. */
const hintOf = (apiKey: string): string | null => (apiKey.length >= 16 ? apiKey.slice(-4) : null);

/** The context a secret is bound to, so a sealed value cannot be moved to another row or owner. */
const bind = (owner: OwnerId, id: string) => `${owner}:${id}`;

export function createVault(db: DatabaseSync, key: Buffer) {
  return {
    add(owner: OwnerId, input: NewProvider): Provider {
      const name = input.name.trim();
      if (name === "") throw new Error("provider name is required");
      if (input.kind === "openrouter" && input.apiKey === "") throw new Error("OpenRouter needs an API key");
      if (input.kind === "acp" && input.acp.command.trim() === "") throw new Error("an ACP provider needs a command");

      const id = randomUUID();
      const secret = input.kind === "openrouter" ? seal(key, bind(owner, id), input.apiKey) : null;
      const acp = input.kind === "acp" ? input.acp : null;
      db.prepare("INSERT INTO providers (id, owner_id, name, kind, secret, key_hint, acp_command, acp_args, acp_key_env) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        id,
        owner,
        name,
        input.kind,
        secret,
        input.kind === "openrouter" ? hintOf(input.apiKey) : null,
        acp?.command ?? null,
        acp ? JSON.stringify(acp.args) : null,
        acp?.keyEnv ?? null,
      );
      // The first provider an owner adds is the one new bots start on.
      db.prepare("INSERT OR IGNORE INTO provider_defaults (owner_id, provider_id) VALUES (?, ?)").run(owner, id);
      return toProvider(
        db.prepare(`SELECT ${COLUMNS} FROM providers WHERE id = ?`).get(id) as Row,
      );
    },

    get(owner: OwnerId, id: ProviderId): Provider | undefined {
      const row = db
        .prepare(`SELECT ${COLUMNS} FROM providers WHERE owner_id = ? AND id = ?`)
        .get(owner, id) as Row | undefined;
      return row && toProvider(row);
    },

    list(owner: OwnerId): Provider[] {
      const rows = db
        .prepare(`SELECT ${COLUMNS} FROM providers WHERE owner_id = ? ORDER BY created_at, name`)
        .all(owner);
      return (rows as Row[]).map(toProvider);
    },

    /** Returns false if `owner` has no such provider. Fails if a bot still uses it. Removing the default moves it to the oldest provider left, which is turned on. */
    remove(owner: OwnerId, id: ProviderId): boolean {
      return inTransaction(db, () => {
        const removed = db.prepare("DELETE FROM providers WHERE owner_id = ? AND id = ?").run(owner, id).changes > 0;
        const next = db.prepare("SELECT id FROM providers WHERE owner_id = ? ORDER BY created_at, name LIMIT 1").get(owner) as { id: string } | undefined;
        if (removed && next && !db.prepare("SELECT 1 FROM provider_defaults WHERE owner_id = ?").get(owner)) {
          db.prepare("UPDATE providers SET enabled = 1 WHERE owner_id = ? AND id = ?").run(owner, next.id);
          db.prepare("INSERT INTO provider_defaults (owner_id, provider_id) VALUES (?, ?)").run(owner, next.id);
        }
        return removed;
      });
    },

    /** Each of the owner's providers, by id: whether it is on, and whether new bots start on it. */
    states(owner: OwnerId): Map<string, ProviderState> {
      const def = db.prepare("SELECT provider_id FROM provider_defaults WHERE owner_id = ?").get(owner) as { provider_id: string } | undefined;
      const rows = db.prepare("SELECT id, enabled FROM providers WHERE owner_id = ?").all(owner) as { id: string; enabled: number }[];
      const models = new Map((db.prepare("SELECT provider_id, model FROM provider_default_models WHERE owner_id = ?").all(owner) as { provider_id: string; model: string }[]).map((r) => [r.provider_id, r.model]));
      return new Map(rows.map((r) => [r.id, { enabled: r.enabled === 1, isDefault: r.id === def?.provider_id, defaultModel: models.get(r.id) ?? null }]));
    },

    /** Choose the model a new bot on this provider starts with, or pass null to clear it. Returns false if `owner` has no such provider. Visibility is not touched. */
    setDefaultModel(owner: OwnerId, id: ProviderId, model: string | null): boolean {
      return inTransaction(db, () => {
        if (!db.prepare("SELECT 1 FROM providers WHERE owner_id = ? AND id = ?").get(owner, id)) return false;
        if (model === null) db.prepare("DELETE FROM provider_default_models WHERE owner_id = ? AND provider_id = ?").run(owner, id);
        else db.prepare("INSERT INTO provider_default_models (owner_id, provider_id, model) VALUES (?, ?, ?) ON CONFLICT (owner_id, provider_id) DO UPDATE SET model = excluded.model").run(owner, id, model);
        return true;
      });
    },

    /** Turn a provider on or off. Returns false if `owner` has no such provider. Throws ProviderIsDefault when asked to turn the default off. */
    setEnabled(owner: OwnerId, id: ProviderId, enabled: boolean): boolean {
      return inTransaction(db, () => {
        if (!enabled && db.prepare("SELECT 1 FROM provider_defaults WHERE owner_id = ? AND provider_id = ?").get(owner, id)) throw new ProviderIsDefault();
        return db.prepare("UPDATE providers SET enabled = ? WHERE owner_id = ? AND id = ?").run(enabled ? 1 : 0, owner, id).changes > 0;
      });
    },

    /** Make a provider the one new bots start on, and turn it on, in one write. Returns false if `owner` has no such provider. */
    setDefault(owner: OwnerId, id: ProviderId): boolean {
      return inTransaction(db, () => {
        if (db.prepare("UPDATE providers SET enabled = 1 WHERE owner_id = ? AND id = ?").run(owner, id).changes === 0) return false;
        db.prepare("INSERT INTO provider_defaults (owner_id, provider_id) VALUES (?, ?) ON CONFLICT (owner_id) DO UPDATE SET provider_id = excluded.provider_id").run(owner, id);
        return true;
      });
    },

    /** Store `apiKey` for a provider of any kind, replacing the one it has. Returns false if `owner` has no such provider. */
    setSecret(owner: OwnerId, id: ProviderId, apiKey: string): boolean {
      if (apiKey.trim() === "") throw new Error("an API key cannot be empty");
      return (
        db
          .prepare("UPDATE providers SET secret = ?, key_hint = ? WHERE owner_id = ? AND id = ?")
          .run(seal(key, bind(owner, id), apiKey), hintOf(apiKey), owner, id).changes > 0
      );
    },

    /** Forget a provider's key. The provider stays. Returns false if `owner` has no such provider. */
    clearSecret(owner: OwnerId, id: ProviderId): boolean {
      return db.prepare("UPDATE providers SET secret = NULL, key_hint = NULL WHERE owner_id = ? AND id = ?").run(owner, id).changes > 0;
    },

    /** The owner's providers that hold a key, by id, with the last four characters written when it was stored (null for a key stored before that was kept). Nothing is decrypted. */
    keys(owner: OwnerId): Map<string, { last4: string | null }> {
      const rows = db.prepare("SELECT id, key_hint FROM providers WHERE owner_id = ? AND secret IS NOT NULL").all(owner) as { id: string; key_hint: string | null }[];
      return new Map(rows.map((r) => [r.id, { last4: r.key_hint }]));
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
