import type { DatabaseSync } from "node:sqlite";
import { recordCapReached } from "../alerts/alerts.ts";
import type { BotId } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import type { Usage } from "../providers/types.ts";

/** A day is the host's local day, the same time zone schedules are read in. */
const dayStart = (now: Date, daysBack: number): string => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack).toISOString();

export type Spend = { runs: number; inputTokens: number; outputTokens: number; costUsd: number };
export type BotUsage = { botId: BotId; name: string; capUsd: number | null; today: Spend; week: Spend };

/** The bot has spent its day's cap. Its message is for the owner and is safe to show. Do not retry the run. */
export class CapReached extends Error {}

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

function spentSince(db: DatabaseSync, ownerId: OwnerId, botId: BotId, since: string): number {
  const row = db
    .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM usage WHERE owner_id = ? AND bot_id = ? AND created_at >= ?")
    .get(ownerId, botId, since) as { cost: number };
  return row.cost;
}

/** What the bot's runs cost today, as providers reported it. */
export const spentToday = (db: DatabaseSync, ownerId: OwnerId, botId: BotId, now: Date = new Date()): number => spentSince(db, ownerId, botId, dayStart(now, 0));

export function getCap(db: DatabaseSync, ownerId: OwnerId, botId: BotId): number | null {
  const row = db.prepare("SELECT daily_cap_usd AS cap FROM bot_caps WHERE owner_id = ? AND bot_id = ?").get(ownerId, botId) as { cap: number } | undefined;
  return row?.cap ?? null;
}

/** Set the bot's daily cap in dollars, or pass null to remove it. The bot must be the owner's. */
export function setCap(db: DatabaseSync, ownerId: OwnerId, botId: BotId, capUsd: number | null): void {
  if (capUsd === null) {
    db.prepare("DELETE FROM bot_caps WHERE owner_id = ? AND bot_id = ?").run(ownerId, botId);
    return;
  }
  if (!Number.isFinite(capUsd) || capUsd <= 0) throw new RangeError("a cap must be more than zero");
  db.prepare(
    `INSERT INTO bot_caps (owner_id, bot_id, daily_cap_usd) VALUES (?, ?, ?)
     ON CONFLICT (bot_id) DO UPDATE SET daily_cap_usd = excluded.daily_cap_usd WHERE owner_id = excluded.owner_id`,
  ).run(ownerId, botId, capUsd);
}

const usd = (n: number): string => `$${n.toFixed(n < 0.01 ? 4 : 2)}`;

/**
 * Call before a bot runs. Throws CapReached when today's reported cost has reached the bot's cap, and leaves
 * one alert per bot per day. Runs that report no cost add nothing, so a cap only counts what providers said.
 * A run that starts under the cap can finish over it: the cap stops the next run, not the current one.
 * `jobId` is the queued job about to run, if any: the alert records it, so the bell shows the failure once.
 */
export function enforceCap(
  db: DatabaseSync,
  ownerId: OwnerId,
  bot: { id: BotId; name: string },
  { jobId, now = new Date() }: { jobId?: number; now?: Date } = {},
): void {
  const cap = getCap(db, ownerId, bot.id);
  if (cap === null) return;
  const since = dayStart(now, 0);
  const spent = spentSince(db, ownerId, bot.id, since);
  if (spent < cap) return;
  const message = `${bot.name} reached its daily cap of ${usd(cap)} (${usd(spent)} spent today) and was stopped. It runs again tomorrow, or when you raise the cap.`;
  const alerted = db
    .prepare("SELECT 1 FROM alerts WHERE owner_id = ? AND kind = 'cap_reached' AND subject_id = ? AND created_at >= ?")
    .get(ownerId, bot.id, since);
  if (!alerted) recordCapReached(db, { ownerId, botId: bot.id, jobId, subjectId: bot.id, message, detail: { capUsd: cap, spentUsd: spent } });
  throw new CapReached(message);
}

/** Every bot the owner has, with today's and the last seven days' spend. A bot that has not run shows zeros. */
export function usageByBot(db: DatabaseSync, ownerId: OwnerId, now = new Date()): BotUsage[] {
  const totals = (since: string): Map<string, Spend> => {
    const rows = db
      .prepare(
        `SELECT bot_id, COUNT(*) AS runs, COALESCE(SUM(input_tokens), 0) AS inputTokens,
                COALESCE(SUM(output_tokens), 0) AS outputTokens, COALESCE(SUM(cost_usd), 0) AS costUsd
           FROM usage WHERE owner_id = ? AND created_at >= ? GROUP BY bot_id`,
      )
      .all(ownerId, since) as (Spend & { bot_id: string })[];
    return new Map(rows.map(({ bot_id, ...spend }) => [bot_id, { ...spend }]));
  };
  const today = totals(dayStart(now, 0));
  const week = totals(dayStart(now, 6));
  const none: Spend = { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const bots = db.prepare("SELECT id, name FROM bots WHERE owner_id = ? ORDER BY created_at, name").all(ownerId) as { id: string; name: string }[];
  return bots.map((b) => ({
    botId: b.id as BotId,
    name: b.name,
    capUsd: getCap(db, ownerId, b.id as BotId),
    today: today.get(b.id) ?? none,
    week: week.get(b.id) ?? none,
  }));
}
