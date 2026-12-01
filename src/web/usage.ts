import type { DatabaseSync } from "node:sqlite";
import type { BotId, Bots } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import { setCap, usageByBot, type BotUsage } from "../usage/usage.ts";
import { HttpError } from "./http.ts";

export type UsageDeps = { db: DatabaseSync; bots: Pick<Bots, "get"> };

/** The calls behind the usage page. Each only touches the given owner's records. */
export function createUsageApi({ db, bots }: UsageDeps) {
  return {
    /** Per bot: today's and the last seven days' spend, and the daily cap. Costs are US dollars as providers reported them. */
    list: (owner: OwnerId): BotUsage[] => usageByBot(db, owner),

    /** Body is `{"capUsd": 5}` to set the bot's daily cap, or `{"capUsd": null}` to remove it. */
    setCap(owner: OwnerId, botId: BotId, body: unknown): { botId: BotId; capUsd: number | null } {
      if (!bots.get(owner, botId)) throw new HttpError(404, "no such bot");
      const cap = isRecord(body) ? body.capUsd : undefined;
      if (cap !== null && (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0 || cap > 1_000_000)) {
        throw new HttpError(400, 'capUsd must be a number of dollars above 0, or null to remove the cap');
      }
      setCap(db, owner, botId, cap);
      return { botId, capUsd: cap };
    },
  };
}

export type UsageApi = ReturnType<typeof createUsageApi>;
