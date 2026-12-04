import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import type { ProviderId, Vault } from "../vault/vault.ts";
import type { ModelSelection } from "./types.ts";

/**
 * One fallback per owner, for all their bots. It names a provider in the same vault the bots use.
 *
 * Invariant, checked on random chains in test/providers-model.test.ts ("a bot's backup is tried before the owner's
 * fallback"): when a model is exhausted, `providers.run` tries the bot's backup first and this fallback after it,
 * asks no model twice for one call, and moves on only for `Exhausted` and `Unauthorized`. Any other error ends the chain.
 */
export function createFallbacks(db: DatabaseSync, vault: Vault) {
  return {
    get(owner: OwnerId): ModelSelection | undefined {
      const row = db.prepare("SELECT provider_id, model FROM provider_fallbacks WHERE owner_id = ?").get(owner) as
        | { provider_id: string; model: string }
        | undefined;
      return row && { providerId: row.provider_id as ProviderId, model: row.model };
    },

    /** Replace the fallback, or pass null to clear it. */
    set(owner: OwnerId, selection: ModelSelection | null): void {
      if (selection === null) {
        db.prepare("DELETE FROM provider_fallbacks WHERE owner_id = ?").run(owner);
        return;
      }
      const model = selection.model.trim();
      if (model === "") throw new Error("a fallback needs a model");
      if (!vault.get(owner, selection.providerId)) throw new Error("that provider is not in your vault");
      db.prepare(
        `INSERT INTO provider_fallbacks (owner_id, provider_id, model) VALUES (?, ?, ?)
         ON CONFLICT (owner_id) DO UPDATE SET provider_id = excluded.provider_id, model = excluded.model`,
      ).run(owner, selection.providerId, model);
    },
  };
}
