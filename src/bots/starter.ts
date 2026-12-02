import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import type { ModelInfo } from "../providers/types.ts";
import type { Providers } from "../providers/providers.ts";
import type { Provider } from "../vault/vault.ts";
import type { Bot, Bots } from "./bots.ts";
import type { ToolName } from "./tools.ts";

export const STARTER_NAME = "Milo";

/** One name, one job, in plain words. A bot on Claude or Codex runs its own tools and ignores the grants below. */
export const STARTER_INSTRUCTIONS =
  "You are Milo. Your one job: help the user with small everyday tasks. Answer questions, draft or tidy short pieces of writing, and keep track of things they ask you to remember. Keep answers short and in plain words. If a request is unclear, ask one question before you start. If you cannot do something, say so and say what would let you.";

/** Only tools that stay on this machine. The web, HTTP, delegate, MCP and computer tools are left for the owner to switch on. */
export const STARTER_TOOLS: readonly ToolName[] = ["ask_user", "memory", "workspace_files"];

/**
 * The model Milo uses on each kind of provider, best first. OpenRouter lists its models in no useful order
 * (the first entries are a router with no fixed price and a free model), so a short list of known cheap models that
 * support tools is tried instead. Claude's first alias is its most expensive. Codex lists its own default first.
 */
const PREFERRED: Record<Provider["kind"], readonly string[]> = {
  openrouter: ["z-ai/glm-5.3-flash", "google/gemma-4-31b-it"],
  claude_cli: ["sonnet"],
  codex_cli: [],
};

/** A model the provider really lists, or undefined when none of the preferred ones is there. */
export function starterModel(kind: Provider["kind"], models: readonly ModelInfo[]): string | undefined {
  const listed = new Set(models.map((m) => m.id));
  return PREFERRED[kind].find((id) => listed.has(id)) ?? (kind === "codex_cli" ? models[0]?.id : undefined);
}

export type StarterDeps = {
  db: DatabaseSync;
  bots: Pick<Bots, "create" | "list">;
  providers: Pick<Providers, "listModels">;
  /** Called when Milo could not be set up. The provider the owner added is kept either way. */
  onError?: (message: string) => void;
};

/**
 * Makes the owner a starter bot the first time they add a provider, on that provider.
 *
 * The owner's row in `starter_bot_offered` is taken before anything slow happens, so two provider adds at once
 * make one bot. It stays when the owner already had bots, and when Milo was made, so deleting Milo does not bring
 * him back. It is given back when Milo could not be set up, so the next provider added tries again.
 */
export function createStarter({ db, bots, providers, onError = () => {} }: StarterDeps) {
  const take = (owner: OwnerId): boolean =>
    db.prepare("INSERT OR IGNORE INTO starter_bot_offered (owner_id) VALUES (?)").run(owner).changes === 1;
  const giveBack = (owner: OwnerId): void => void db.prepare("DELETE FROM starter_bot_offered WHERE owner_id = ?").run(owner);

  return {
    /** The new bot, or null when there is nothing to do or Milo could not be set up. Never throws. */
    async offer(owner: OwnerId, provider: Pick<Provider, "id" | "kind">, signal?: AbortSignal): Promise<Bot | null> {
      if (!take(owner)) return null;
      try {
        if (bots.list(owner).length > 0) return null;
        const model = starterModel(provider.kind, await providers.listModels(owner, provider.id, signal));
        if (model === undefined) {
          giveBack(owner);
          onError(`none of the models ${STARTER_NAME} prefers is listed by this ${provider.kind} provider`);
          return null;
        }
        return bots.create(owner, {
          name: STARTER_NAME,
          instructions: STARTER_INSTRUCTIONS,
          selection: { providerId: provider.id, model },
          tools: STARTER_TOOLS,
        });
      } catch (err) {
        giveBack(owner);
        onError(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
  };
}

export type Starter = ReturnType<typeof createStarter>;
