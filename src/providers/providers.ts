import type { DatabaseSync } from "node:sqlite";
import { recordProviderError } from "../alerts/alerts.ts";
import type { OwnerId } from "../db/owner.ts";
import type { ProviderKind, Vault } from "../vault/vault.ts";
import { acpDriver, acpEnv } from "./acp.ts";
import { claudeDriver } from "./claude.ts";
import { codexDriver } from "./codex.ts";
import { createFallbacks } from "./fallback.ts";
import { checkCliKey, type KeyCheckOptions } from "./key-check.ts";
import { checkApiKey, openRouterDriver, type OpenRouterOptions } from "./openrouter.ts";
import { CatalogUnavailable, createProbe, type Catalog, type ProbeOptions } from "./probe.ts";
import { failoverAware, movesOn, retryingFetch, type RetryPolicy } from "./retry.ts";
import { addUsage, spentBefore, withSpent, type Driver, type ModelSelection, type RunRequest, type RunResult } from "./types.ts";

export { CatalogUnavailable, type Catalog };

/** The provider needs an API key and has none: an OpenRouter provider whose key was removed. Its message says where to add one. */
export class NeedsKey extends Error {}

export type ProviderOptions = {
  openRouter?: Omit<OpenRouterOptions, "apiKey">;
  claudeCommand?: string;
  codexCommand?: string;
  retry?: Partial<RetryPolicy>;
  probe?: ProbeOptions;
  keyCheck?: KeyCheckOptions;
};

/**
 * Picks the driver for a stored provider and hands OpenRouter its key from the vault. The model arrives
 * with every call, so switching a bot's model or provider needs no state here.
 *
 * A rate-limited OpenRouter request is retried inside the driver's `fetch`, waiting as the response headers
 * ask. When a provider is exhausted or refuses its key, `run` answers from the bot's backup, then the owner's fallback, instead. Every failed call
 * leaves one provider alert, whether or not the fallback saved the turn. What the failed call spent before it gave
 * up is added to the fallback's usage, or to its error's when the fallback fails too.
 */
export function createProviders(db: DatabaseSync, vault: Vault, opts: ProviderOptions = {}) {
  const fallbacks = createFallbacks(db, vault);
  const probe = createProbe(opts.probe);
  const commands = { claude_cli: opts.claudeCommand ?? "claude", codex_cli: opts.codexCommand ?? "codex" };

  async function withDriver<T>(owner: OwnerId, providerId: ModelSelection["providerId"], use: (d: Driver) => Promise<T>): Promise<T> {
    const provider = vault.get(owner, providerId);
    if (!provider) throw new Error(`no provider ${providerId} for this owner`);
    const hasKey = vault.keys(owner).has(providerId);
    const withKey = <T>(build: (apiKey: string) => Promise<T>): Promise<T> =>
      vault.useSecret(owner, providerId, (apiKey) =>
        build(apiKey).catch((err: unknown) => {
          throw withoutSecret(err, apiKey);
        }),
      );
    switch (provider.kind) {
      case "openrouter":
        if (!hasKey) throw new NeedsKey(`${provider.name} has no API key. Add one on its page in Settings.`);
        return withKey((apiKey) => use(openRouterDriver({ ...opts.openRouter, apiKey, fetch: retryingFetch(opts.openRouter?.fetch ?? fetch, opts.retry) })));
      case "claude_cli":
        return hasKey ? withKey((apiKey) => use(failoverAware(claudeDriver(opts.claudeCommand, undefined, apiKey)))) : use(failoverAware(claudeDriver(opts.claudeCommand)));
      case "codex_cli":
        return hasKey ? withKey((apiKey) => use(failoverAware(codexDriver(opts.codexCommand, apiKey)))) : use(failoverAware(codexDriver(opts.codexCommand)));
      case "acp": {
        const launch = provider.acp;
        if (!launch) throw new Error(`${provider.name} has no command to start`);
        const driver = (apiKey?: string) => failoverAware(acpDriver(launch, { env: acpEnv(launch.keyEnv, apiKey), secret: apiKey }));
        return hasKey && launch.keyEnv !== null ? withKey((apiKey) => use(driver(apiKey))) : use(driver());
      }
      default: {
        const unhandled: never = provider.kind;
        throw new Error(`no driver for provider kind ${unhandled}`);
      }
    }
  }

  /**
   * The provider's models and, for a command-line tool, its runtime. A tool is probed (see `createProbe`); OpenRouter
   * is asked every time and has no runtime. Rejects with `CatalogUnavailable` when the models cannot be listed.
   */
  async function catalog(owner: OwnerId, providerId: ModelSelection["providerId"], req: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<Catalog> {
    const provider = vault.get(owner, providerId);
    if (provider === undefined) throw new Error(`no provider ${providerId} for this owner`);
    const kind = provider.kind;
    if (kind === "openrouter") {
      try {
        return { models: await withDriver(owner, providerId, (d) => d.listModels(req.signal)), runtime: null };
      } catch (err) {
        if (req.signal?.aborted) throw err;
        throw new CatalogUnavailable(err instanceof Error ? err.message : String(err), "failed", null, err);
      }
    }
    const list = (signal: AbortSignal) => withDriver(owner, providerId, (d) => d.listModels(signal));
    if (kind === "acp") return probe.get(providerId, provider.acp?.command ?? "", list, { ...req, version: false });
    return probe.get(providerId, commands[kind], list, req);
  }

  const runOn = (owner: OwnerId, { providerId, model, effort }: RunSelection, req: Omit<RunRequest, "model" | "effort">): Promise<RunResult> =>
    withDriver(owner, providerId, (d) => d.run({ ...req, model, ...(effort ? { effort } : {}) }));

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
    /** Check a key before it goes in the vault: OpenRouter's `/key`, or for a CLI the provider's own model list. An ACP agent has no public key check, so its key is kept as given. Rejects with KeyRejected if the key is bad. */
    verifyKey: (kind: ProviderKind, apiKey: string, signal?: AbortSignal): Promise<void> =>
      kind === "openrouter" ? checkApiKey({ ...opts.openRouter, apiKey }, signal) : kind === "acp" ? Promise.resolve() : checkCliKey(kind, apiKey, opts.keyCheck, signal),

    catalog,

    /** Every model the provider offers, the ones it hides included. */
    listModels: async (owner: OwnerId, providerId: ModelSelection["providerId"], signal?: AbortSignal) => (await catalog(owner, providerId, { signal })).models,

    /** The owner's fallback for every bot, or undefined. Pass null to `setFallback` to clear it. */
    getFallback: fallbacks.get,
    setFallback: fallbacks.set,

    /**
     * The selection's effort belongs to its model, so a backup or fallback answers with its own default, never this one.
     * `at` names the bot the call runs for, and its job if one is running, so a failure's alert can say which.
     * `at.backup` is the bot's own backup model. When the model runs out of retries, the backup is tried first and
     * the owner's fallback after it; a backup that also runs out of retries or refuses its key moves on to the
     * fallback. Any other error stops the chain. Each model gets the same prompt, which holds the whole conversation
     * as text, so no provider depends on what an earlier one saw.
     * `openRouterOnly` is for a run whose tool limits only OpenRouter obeys: an OpenRouter call does not try a CLI
     * provider, backup or fallback, because those drivers ignore the tool set. A CLI call already ignores it, so it
     * keeps both.
     */
    async run(
      owner: OwnerId,
      selection: RunSelection,
      req: Omit<RunRequest, "model" | "effort">,
      at: RunFor & { openRouterOnly?: boolean; backup?: ModelSelection | null },
    ): Promise<RunResult> {
      if (selection.model.trim() === "") throw new Error("a model is required");
      try {
        return await runOn(owner, selection, req);
      } catch (err) {
        const kind = (id: ModelSelection["providerId"]) => vault.get(owner, id)?.kind;
        const hops: { on: ModelSelection; backup: boolean }[] = [];
        if (movesOn(err)) {
          const fallback = fallbacks.get(owner);
          for (const hop of [at.backup ? { on: at.backup, backup: true } : undefined, fallback ? { on: fallback, backup: false } : undefined]) {
            if (!hop) continue;
            if (at.openRouterOnly && kind(selection.providerId) === "openrouter" && kind(hop.on.providerId) !== "openrouter") continue;
            if ([selection, ...hops.map((h) => h.on)].some((o) => o.providerId === hop.on.providerId && o.model === hop.on.model)) continue;
            hops.push(hop);
          }
        }
        if (hops.length === 0) {
          alert(owner, at, selection, err, req);
          throw err;
        }
        let spent = spentBefore(err);
        const failed: { on: ModelSelection; err: unknown }[] = [];
        for (const { on, backup } of hops) {
          try {
            const result = await runOn(owner, on, req);
            alert(owner, at, selection, err, req, backup ? { answeredBy: on, via: "backup" } : { answeredBy: on });
            for (const f of failed) alert(owner, at, f.on, f.err, req);
            return { ...result, usage: addUsage(spent, result.usage) };
          } catch (hopErr) {
            failed.push({ on, err: hopErr });
            spent = addUsage(spent, spentBefore(hopErr));
            if (!movesOn(hopErr)) break;
          }
        }
        const last = failed[failed.length - 1]!;
        alert(owner, at, selection, err, req, { fallback: last.on, fallbackFailed: true });
        for (const f of failed) alert(owner, at, f.on, f.err, req);
        throw withSpent(last.err, spent);
      }
    },
  };
}
export type Providers = ReturnType<typeof createProviders>;

/** A model to run, and the effort chosen for it. */
export type RunSelection = ModelSelection & { effort?: string | null };

/** Who a provider call runs for: the bot, and the queued job when one is running. */
export type RunFor = { botId: string; jobId?: number };

/**
 * The error with every copy of the key replaced, in place so its class survives (the fallback looks for
 * `Exhausted` and `Unauthorized`). A provider may echo the key back in its error text, and that text reaches the chat, the job's
 * reason and the bell.
 */
export function withoutSecret(err: unknown, secret: string): unknown {
  if (!(err instanceof Error) || secret === "" || !`${err.message}\n${err.stack}`.includes(secret)) return err;
  const hide = (text: string): string => text.replaceAll(secret, "[key hidden]");
  try {
    err.message = hide(err.message);
    if (err.stack) err.stack = hide(err.stack);
    return err;
  } catch {
    return withSpent(new Error(hide(err.message)), spentBefore(err)); // a DOMException's message cannot be set
  }
}
