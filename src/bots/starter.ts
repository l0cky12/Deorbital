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
  return PREFERRED[kind].find((id) => listed.has(id)) ?? (kind === "codex_cli" ? models.find((m) => m.listed)?.id : undefined);
}

export type StarterDeps = {
  db: DatabaseSync;
  bots: Pick<Bots, "create" | "list">;
  providers: Pick<Providers, "listModels">;
  /** Called when Milo could not be set up. The provider the owner added is kept either way. */
  onError?: (message: string) => void;
  /** How long the model lookup may take before Milo is skipped, so a stalled provider cannot hold up the add. */
  lookupTimeoutMs?: number;
};

/**
 * Makes the owner a starter bot the first time they add a provider, on that provider.
 *
 * Attempts for one owner run one after another, in the order the providers were saved, so the first provider that can
 * give Milo a model gets him. The owner's row in `starter_bot_offered` is the "already decided" mark. The checks, the bot
 * and the mark are written after the model lookup with no `await` between them, so nothing else in this process runs in
 * between: an owner who made a bot while the lookup ran gets no Milo, and a process that stops during the lookup leaves
 * no mark behind. The bot comes before the mark, so a stop between them leaves a Milo and no mark, which the next provider
 * added repairs by taking the mark. The mark stays when the owner already had bots and when Milo was made, so deleting
 * Milo does not bring him back. When Milo could not be set up there is no mark, so the next provider added tries again.
 */
export function createStarter({ db, bots, providers, onError = () => {}, lookupTimeoutMs = 10_000 }: StarterDeps) {
  const offered = (owner: OwnerId): boolean => db.prepare("SELECT 1 FROM starter_bot_offered WHERE owner_id = ?").get(owner) !== undefined;
  const take = (owner: OwnerId): void => void db.prepare("INSERT OR IGNORE INTO starter_bot_offered (owner_id) VALUES (?)").run(owner);
  const report = (message: string): void => {
    try {
      onError(message);
    } catch {
      // A broken logger must not fail the provider that was just saved.
    }
  };

  async function attempt(owner: OwnerId, provider: Pick<Provider, "id" | "kind">, signal?: AbortSignal): Promise<Bot | null> {
    try {
      if (offered(owner)) return null;
      if (bots.list(owner).length > 0) return take(owner), null;
      const deadline = AbortSignal.timeout(lookupTimeoutMs);
      const model = starterModel(provider.kind, await providers.listModels(owner, provider.id, signal ? AbortSignal.any([signal, deadline]) : deadline));
      if (model === undefined) {
        report(`none of the models ${STARTER_NAME} prefers is listed by this ${provider.kind} provider`);
        return null;
      }
      // No await from here on.
      if (offered(owner)) return null;
      if (bots.list(owner).length > 0) return take(owner), null;
      const bot = bots.create(owner, {
        name: STARTER_NAME,
        instructions: STARTER_INSTRUCTIONS,
        selection: { providerId: provider.id, model },
        tools: STARTER_TOOLS,
      });
      take(owner);
      return bot;
    } catch (err) {
      report(err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  const lines = new Map<OwnerId, Promise<unknown>>();

  return {
    /** The new bot, or null when there is nothing to do or Milo could not be set up. Never throws. Call it right after saving the provider. */
    offer(owner: OwnerId, provider: Pick<Provider, "id" | "kind">, signal?: AbortSignal): Promise<Bot | null> {
      const turn = (lines.get(owner) ?? Promise.resolve()).then(() => attempt(owner, provider, signal));
      lines.set(owner, turn);
      return turn;
    },
  };
}

export type Starter = ReturnType<typeof createStarter>;
