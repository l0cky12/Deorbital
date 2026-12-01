import type { DatabaseSync } from "node:sqlite";
import { recordProviderError } from "../alerts/alerts.ts";
import type { OwnerId } from "../db/owner.ts";
import type { Vault } from "../vault/vault.ts";
import { claudeDriver } from "./claude.ts";
import { codexDriver } from "./codex.ts";
import { createFallbacks } from "./fallback.ts";
import { checkApiKey, openRouterDriver, type OpenRouterOptions } from "./openrouter.ts";
import { Exhausted, rateLimitAware, retryingFetch, type RetryPolicy } from "./retry.ts";
import type { Driver, ModelInfo, ModelSelection, RunRequest, RunResult } from "./types.ts";

export type ProviderOptions = {
  openRouter?: Omit<OpenRouterOptions, "apiKey">;
  claudeCommand?: string;
  codexCommand?: string;
  retry?: Partial<RetryPolicy>;
};

/**
 * Picks the driver for a stored provider and hands OpenRouter its key from the vault. The model arrives
 * with every call, so switching a bot's model or provider needs no state here.
 *
 * A rate-limited OpenRouter request is retried inside the driver's `fetch`, waiting as the response headers
 * ask. When a provider is exhausted, `run` answers from the owner's fallback instead. Every failed call
 * leaves one provider alert, whether or not the fallback saved the turn.
 */
export function createProviders(db: DatabaseSync, vault: Vault, opts: ProviderOptions = {}) {
  const fallbacks = createFallbacks(db, vault);

  async function withDriver<T>(owner: OwnerId, providerId: ModelSelection["providerId"], use: (d: Driver) => Promise<T>): Promise<T> {
    const provider = vault.get(owner, providerId);
    if (!provider) throw new Error(`no provider ${providerId} for this owner`);
    switch (provider.kind) {
      case "openrouter":
        return vault.useSecret(owner, providerId, (apiKey) =>
          use(openRouterDriver({ ...opts.openRouter, apiKey, fetch: retryingFetch(opts.openRouter?.fetch ?? fetch, opts.retry) })),
        );
      case "claude_cli":
        return use(rateLimitAware(claudeDriver(opts.claudeCommand)));
      case "codex_cli":
        return use(rateLimitAware(codexDriver(opts.codexCommand)));
      default: {
        const unhandled: never = provider.kind;
        throw new Error(`no driver for provider kind ${unhandled}`);
      }
    }
  }

  const runOn = (owner: OwnerId, { providerId, model }: ModelSelection, req: Omit<RunRequest, "model">): Promise<RunResult> =>
    withDriver(owner, providerId, (d) => d.run({ ...req, model }));

  /** One alert per failed call. A call the caller cancelled did not fail. */
  function alert(owner: OwnerId, on: ModelSelection, err: unknown, req: Pick<RunRequest, "signal">, detail: object = {}): void {
    if (req.signal?.aborted) return;
    recordProviderError(db, {
      ownerId: owner,
      subjectId: on.providerId,
      message: err instanceof Error ? err.message : String(err),
      detail: { model: on.model, ...detail },
    });
  }

  return {
    /** Check an OpenRouter key before it goes in the vault. Rejects with KeyRejected if the key is bad. */
    verifyKey: (apiKey: string, signal?: AbortSignal): Promise<void> => checkApiKey({ ...opts.openRouter, apiKey }, signal),

    listModels: (owner: OwnerId, providerId: ModelSelection["providerId"], signal?: AbortSignal): Promise<ModelInfo[]> =>
      withDriver(owner, providerId, (d) => d.listModels(signal)),

    /** The owner's fallback for every bot, or undefined. Pass null to `setFallback` to clear it. */
    getFallback: fallbacks.get,
    setFallback: fallbacks.set,

    /**
     * `openRouterOnly` is for a run whose tool limits only OpenRouter obeys: the owner's fallback is skipped
     * when it names a CLI provider, because those drivers ignore the tool set.
     */
    async run(owner: OwnerId, selection: ModelSelection, req: Omit<RunRequest, "model">, opts: { openRouterOnly?: boolean } = {}): Promise<RunResult> {
      if (selection.model.trim() === "") throw new Error("a model is required");
      try {
        return await runOn(owner, selection, req);
      } catch (err) {
        let fallback = err instanceof Exhausted ? fallbacks.get(owner) : undefined;
        if (fallback && opts.openRouterOnly && vault.get(owner, fallback.providerId)?.kind !== "openrouter") fallback = undefined;
        if (!fallback || (fallback.providerId === selection.providerId && fallback.model === selection.model)) {
          alert(owner, selection, err, req);
          throw err;
        }
        try {
          const result = await runOn(owner, fallback, req);
          alert(owner, selection, err, req, { answeredBy: fallback });
          return result;
        } catch (fallbackErr) {
          alert(owner, selection, err, req, { fallback, fallbackFailed: true });
          alert(owner, fallback, fallbackErr, req);
          throw fallbackErr;
        }
      }
    },
  };
}
export type Providers = ReturnType<typeof createProviders>;
