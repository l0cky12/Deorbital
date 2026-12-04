import type { DatabaseSync } from "node:sqlite";

export type Recorded = { runs: number; inputTokens: number; outputTokens: number; costUsd: number };

/** Everything the usage table holds for one of the owner's bots, added up. */
export function recorded(db: DatabaseSync, ownerId: string, botId: string): Recorded {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS runs, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens,
              COALESCE(SUM(cost_usd), 0) AS costUsd
         FROM usage WHERE owner_id = ? AND bot_id = ?`,
    )
    .get(ownerId, botId) as Recorded;
  return { ...row };
}
