import type { BotId } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { ImproveError, type Improve, type ImproveErrorCode, type Proposal } from "../improve/improve.ts";
import { isRecord } from "../providers/types.ts";
import { HttpError } from "./http.ts";

const STATUS: Record<ImproveErrorCode, number> = { not_found: 404, unsupported: 409, busy: 409, waiting: 409, stale: 409, decided: 409, invalid: 400, failed: 502 };

/** Run an improve call, turning an expected failure into the right status and leaving real bugs alone. */
async function asRequest<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ImproveError) throw new HttpError(STATUS[err.code], err.message);
    throw err;
  }
}

/**
 * The calls behind "Review my work" in the bot panel. They run only for the signed-in owner's own requests. Nothing here is a tool a bot
 * can call, and `accept` is the one call that applies a proposal.
 */
export function createImproveApi({ improve }: { improve: Improve }) {
  return {
    proposals: (owner: OwnerId, botId: BotId): Promise<Proposal[]> => asRequest(() => improve.pending(owner, botId)),
    review: (owner: OwnerId, botId: BotId, signal: AbortSignal): Promise<Proposal[]> => asRequest(() => improve.review(owner, botId, signal)),
    edit: (owner: OwnerId, id: number, body: unknown): Promise<Proposal> => asRequest(() => improve.edit(owner, id, isRecord(body) ? body.text : undefined)),
    accept: (owner: OwnerId, id: number): Promise<Proposal> => asRequest(() => improve.accept(owner, id)),
    reject: (owner: OwnerId, id: number): Promise<Proposal> => asRequest(() => improve.reject(owner, id)),
  };
}

export type ImproveApi = ReturnType<typeof createImproveApi>;
