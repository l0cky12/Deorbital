import type { DatabaseSync } from "node:sqlite";
import type { BotId } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import type { Usage } from "../providers/types.ts";

/** Store what one answered message used. Pass `undefined` when the provider reported nothing: the run still counts. */
export function recordUsage(
  db: DatabaseSync,
  r: { ownerId: OwnerId; botId: BotId; conversationId: string; usage: Usage | undefined },
): void {
  db.prepare("INSERT INTO usage (owner_id, bot_id, conversation_id, input_tokens, output_tokens, cost_usd) VALUES (?, ?, ?, ?, ?, ?)").run(
    r.ownerId,
    r.botId,
    r.conversationId,
    r.usage?.inputTokens ?? null,
    r.usage?.outputTokens ?? null,
    r.usage?.costUsd ?? null,
  );
}
