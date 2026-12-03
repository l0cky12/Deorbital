import type { OwnerId } from "../db/owner.ts";
import type { ModelPrefs } from "../providers/model-prefs.ts";
import { CatalogUnavailable, type Providers } from "../providers/providers.ts";
import { isRecord, type ModelInfo, type Runtime } from "../providers/types.ts";
import { defaultShown, isShown, type Prefs } from "../providers/visibility.ts";
import type { ProviderId, Vault } from "../vault/vault.ts";
import { HttpError } from "./http.ts";

/** A model as the pages get it: the provider's own flag, and what the provider's defaults give it. */
export type ModelView = ModelInfo & { defaultShown: boolean };
export type CatalogView = { models: (ModelView & { shown: boolean })[]; prefs: Prefs | null; shown: number; total: number; runtime: Runtime | null };

export type ModelsDeps = {
  vault: Pick<Vault, "get">;
  providers: Pick<Providers, "catalog">;
  prefs: ModelPrefs;
};

export type ListRequest = { fresh: boolean; signal?: AbortSignal };

const MAX_MODEL_ID = 200;

/**
 * The calls behind the model lists: a provider's catalog, the models that show, and which ones the owner chose to show.
 * A model that does not show is still usable: nothing here stops a bot from storing its id.
 */
export function createModelsApi({ vault, providers, prefs }: ModelsDeps) {
  function owned(owner: OwnerId, id: ProviderId): void {
    if (!vault.get(owner, id)) throw new HttpError(404, "no such provider");
  }

  async function load(owner: OwnerId, id: ProviderId, req: ListRequest): Promise<{ models: (ModelView & { shown: boolean })[]; saved: Prefs | null; runtime: Runtime | null }> {
    owned(owner, id);
    try {
      const { models, runtime } = await providers.catalog(owner, id, req);
      const saved = prefs.get(owner, id);
      return { models: models.map((m) => ({ ...m, defaultShown: defaultShown(m), shown: isShown(saved, m) })), saved, runtime };
    } catch (err) {
      if (req.signal?.aborted) throw new HttpError(499, "the request was cancelled");
      if (err instanceof CatalogUnavailable) throw new HttpError(502, err.message, { code: err.code, runtime: err.runtime, prefs: prefs.get(owner, id) });
      throw err;
    }
  }

  return {
    /** What shows: the models the owner has not hidden. */
    async models(owner: OwnerId, id: ProviderId, req: ListRequest): Promise<ModelView[]> {
      const { models } = await load(owner, id, req);
      return models.filter((m) => m.shown).map(({ shown: _, ...m }) => m);
    },

    async catalog(owner: OwnerId, id: ProviderId, req: ListRequest): Promise<CatalogView> {
      const { models, saved, runtime } = await load(owner, id, req);
      return { models, prefs: saved, shown: models.filter((m) => m.shown).length, total: models.length, runtime };
    },

    /** `{ model, shown }` switches one model, `{ base: "none" }` hides them all. */
    setVisibility(owner: OwnerId, id: ProviderId, body: unknown): { prefs: Prefs } {
      owned(owner, id);
      if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
      const { base, model, shown } = body;
      if (base !== undefined && (model !== undefined || shown !== undefined)) throw new HttpError(400, "Send either a base or one model, not both.");
      if (base !== undefined) {
        if (base !== "none") throw new HttpError(400, 'base must be "none"');
        return { prefs: prefs.hideAll(owner, id) };
      }
      if (model === undefined) throw new HttpError(400, "Send a base or a model.");
      if (typeof model !== "string" || model === "") throw new HttpError(400, "A model ID is required.");
      if (model.length > MAX_MODEL_ID) throw new HttpError(400, `A model ID is at most ${MAX_MODEL_ID} characters.`);
      if (typeof shown !== "boolean") throw new HttpError(400, "A model's visibility must be true or false.");
      return { prefs: prefs.setModel(owner, id, model, shown) };
    },

    resetVisibility(owner: OwnerId, id: ProviderId): { prefs: null } {
      owned(owner, id);
      return { prefs: prefs.reset(owner, id) };
    },
  };
}
export type ModelsApi = ReturnType<typeof createModelsApi>;
