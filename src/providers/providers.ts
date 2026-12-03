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
          use(openRouterDriver({ ...opts.openRouter, apiKey, fetch: retryingFetch(opts.openRouter?.fetch ?? fetch, opts.retry) })).catch(
            (err: unknown) => {
              throw withoutSecret(err, apiKey);
            },
          ),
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
  function alert(owner: OwnerId, at: RunFor, on: ModelSelection, err: unknown, req: Pick<RunRequest, "signal">, detail: object = {}): void {
    if (req.signal?.aborted) return;
    recordProviderError(db, {
      ownerId: owner,
      botId: at.botId,
      jobId: at.jobId,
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
     * `at` names the bot the call runs for, and its job if one is running, so a failure's alert can say which.
     * `openRouterOnly` is for a run whose tool limits only OpenRouter obeys: an OpenRouter call does not fall back
     * to a CLI provider, because those drivers ignore the tool set. A CLI call already ignores it, so it keeps its
     * fallback.
     */
    async run(owner: OwnerId, selection: ModelSelection, req: Omit<RunRequest, "model">, at: RunFor & { openRouterOnly?: boolean }): Promise<RunResult> {
      if (selection.model.trim() === "") throw new Error("a model is required");
      try {
        return await runOn(owner, selection, req);
      } catch (err) {
        // A computer run's coordinate system, limits and laptop session belong to the bot's own model, so it never falls
        // back, nor does a bot that may use a laptop it cannot reach now.
        let fallback = err instanceof Exhausted && !req.tools?.screen && !req.tools?.screenUnavailable ? fallbacks.get(owner) : undefined;
        const kind = (id: ModelSelection["providerId"]) => vault.get(owner, id)?.kind;
        if (fallback && at.openRouterOnly && kind(selection.providerId) === "openrouter" && kind(fallback.providerId) !== "openrouter") fallback = undefined;
        if (!fallback || (fallback.providerId === selection.providerId && fallback.model === selection.model)) {
          alert(owner, at, selection, err, req);
          throw err;
        }
        try {
          const result = await runOn(owner, fallback, req);
          alert(owner, at, selection, err, req, { answeredBy: fallback });
          return result;
        } catch (fallbackErr) {
          alert(owner, at, selection, err, req, { fallback, fallbackFailed: true });
          alert(owner, at, fallback, fallbackErr, req);
          throw fallbackErr;
        }
      }
    },
  };
}
export type Providers = ReturnType<typeof createProviders>;

/** Who a provider call runs for: the bot, and the queued job when one is running. */
export type RunFor = { botId: string; jobId?: number };

/**
 * The error with every copy of the key replaced, in place so its class survives (the fallback looks for
 * `Exhausted`). A provider may echo the key back in its error text, and that text reaches the chat, the job's
 * reason and the bell.
 */
function withoutSecret(err: unknown, secret: string): unknown {
  if (!(err instanceof Error) || secret === "" || !`${err.message}\n${err.stack}`.includes(secret)) return err;
  const hide = (text: string): string => text.replaceAll(secret, "[key hidden]");
  try {
    err.message = hide(err.message);
    if (err.stack) err.stack = hide(err.stack);
    return err;
  } catch {
    return new Error(hide(err.message)); // a DOMException's message cannot be set
  }
}
