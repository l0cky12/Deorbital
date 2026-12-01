import type { OwnerId } from "../db/owner.ts";
import type { Vault } from "../vault/vault.ts";
import { claudeDriver } from "./claude.ts";
import { codexDriver } from "./codex.ts";
import { checkApiKey, openRouterDriver, type OpenRouterOptions } from "./openrouter.ts";
import type { Driver, ModelInfo, ModelSelection, RunRequest, RunResult } from "./types.ts";

export type ProviderOptions = {
  openRouter?: Omit<OpenRouterOptions, "apiKey">;
  claudeCommand?: string;
  codexCommand?: string;
};

/**
 * Picks the driver for a stored provider and hands OpenRouter its key from the vault. The model arrives
 * with every call, so switching a bot's model or provider needs no state here.
 */
export function createProviders(vault: Vault, opts: ProviderOptions = {}) {
  async function withDriver<T>(owner: OwnerId, providerId: ModelSelection["providerId"], use: (d: Driver) => Promise<T>): Promise<T> {
    const provider = vault.get(owner, providerId);
    if (!provider) throw new Error(`no provider ${providerId} for this owner`);
    switch (provider.kind) {
      case "openrouter":
        return vault.useSecret(owner, providerId, (apiKey) => use(openRouterDriver({ ...opts.openRouter, apiKey })));
      case "claude_cli":
        return use(claudeDriver(opts.claudeCommand));
      case "codex_cli":
        return use(codexDriver(opts.codexCommand));
      default: {
        const unhandled: never = provider.kind;
        throw new Error(`no driver for provider kind ${unhandled}`);
      }
    }
  }

  return {
    /** Check an OpenRouter key before it goes in the vault. Rejects with KeyRejected if the key is bad. */
    verifyKey: (apiKey: string, signal?: AbortSignal): Promise<void> => checkApiKey({ ...opts.openRouter, apiKey }, signal),

    listModels: (owner: OwnerId, providerId: ModelSelection["providerId"], signal?: AbortSignal): Promise<ModelInfo[]> =>
      withDriver(owner, providerId, (d) => d.listModels(signal)),

    async run(owner: OwnerId, { providerId, model }: ModelSelection, req: Omit<RunRequest, "model">): Promise<RunResult> {
      if (model.trim() === "") throw new Error("a model is required");
      return withDriver(owner, providerId, (d) => d.run({ ...req, model }));
    },
  };
}
export type Providers = ReturnType<typeof createProviders>;
