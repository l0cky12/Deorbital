import type { DatabaseSync } from "node:sqlite";
import { inTransaction } from "../db/transaction.ts";
import type { OwnerId } from "../db/owner.ts";
import type { ProviderId } from "../vault/vault.ts";
import { isRecord } from "./types.ts";
import { HIDE_ALL, withModel, type Prefs } from "./visibility.ts";

function parse(text: string): Prefs {
  const row: unknown = JSON.parse(text);
  if (!isRecord(row) || (row.base !== "default" && row.base !== "none") || !isRecord(row.over)) throw new Error("saved model choices are not in the expected shape");
  return { base: row.base, over: Object.fromEntries(Object.entries(row.over).filter((e): e is [string, boolean] => typeof e[1] === "boolean")) };
}

/** The owner's saved model choices for each provider. */
export function createModelPrefs(db: DatabaseSync) {
  const read = (owner: OwnerId, id: ProviderId): Prefs | null => {
    const row = db.prepare("SELECT prefs FROM provider_model_prefs WHERE owner_id = ? AND provider_id = ?").get(owner, id) as { prefs: string } | undefined;
    return row ? parse(row.prefs) : null;
  };
  const write = (owner: OwnerId, id: ProviderId, prefs: Prefs): Prefs => {
    db.prepare(
      "INSERT INTO provider_model_prefs (owner_id, provider_id, prefs) VALUES (?, ?, ?) ON CONFLICT (owner_id, provider_id) DO UPDATE SET prefs = excluded.prefs",
    ).run(owner, id, JSON.stringify(prefs));
    return prefs;
  };

  return {
    get: read,
    setModel: (owner: OwnerId, id: ProviderId, model: string, shown: boolean): Prefs => inTransaction(db, () => write(owner, id, withModel(read(owner, id), model, shown))),
    hideAll: (owner: OwnerId, id: ProviderId): Prefs => write(owner, id, HIDE_ALL),
    /** Back to the provider's defaults. */
    reset(owner: OwnerId, id: ProviderId): null {
      db.prepare("DELETE FROM provider_model_prefs WHERE owner_id = ? AND provider_id = ?").run(owner, id);
      return null;
    },
  };
}
export type ModelPrefs = ReturnType<typeof createModelPrefs>;
