import { createHmac, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { recordAction } from "../activity/log.ts";
import type { BotId, Bots } from "../bots/bots.ts";
import { MAX_MESSAGE_CHARS, type Chat } from "../chat/chat.ts";
import type { OwnerId } from "../db/owner.ts";
import { inTransaction } from "../db/transaction.ts";
import { isRecord } from "../providers/types.ts";
import type { Queue } from "../queue/queue.ts";
import { HttpError, parseJson } from "./http.ts";

export const WAKE_SECRET_MIN_CHARS = 32;
export const TIMESTAMP_HEADER = "x-deorbital-timestamp";
export const SIGNATURE_HEADER = "x-deorbital-signature";

/** How far a request's timestamp may be from the server's clock, either way. Also how long a used signature is remembered. */
const TOLERANCE_MS = 5 * 60_000;

/**
 * The signature a caller sends: `sha256=` and the hex HMAC-SHA256, under the shared secret, of
 * `<timestamp>.<path>.<body>`. The timestamp is whole seconds since 1970. The path is the request path, so
 * a signed call for one bot cannot be replayed against another.
 */
export function signWake(secret: string, timestamp: string, path: string, body: Buffer | string): string {
  return "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${path}.`).update(body).digest("hex");
}

export type WakeDeps = {
  /** The shared secret. Without one every call is refused, because nothing could prove who sent it. */
  secret: string | undefined;
  db: DatabaseSync;
  bots: Pick<Bots, "get">;
  chat: Pick<Chat, "start">;
  queue: Pick<Queue, "enqueue">;
  now?: () => Date;
};

/**
 * Wake a bot from outside. A signed call starts a new conversation and queues the message as a job in it, with
 * `wake` as its source, answering at once with the conversation's id. The queue's worker runs it when the bot
 * is free, so a woken run waits behind the bot's running job, survives a restart, and a failure shows in the
 * bell as a failed job. The message comes from outside, so every tool call in the run waits for a person's
 * approval, whatever the bot's rules say. A rule of `block` still blocks.
 */
export function createWakeApi(deps: WakeDeps) {
  const now = deps.now ?? (() => new Date());
  const used = new Map<string, number>();

  /** Throws unless the call carries a fresh, correct, never-before-used signature. */
  function verify(headers: Record<string, string | string[] | undefined>, path: string, body: Buffer): void {
    if (!deps.secret) throw new HttpError(503, `wake is off: set DEORBITAL_WAKE_SECRET to at least ${WAKE_SECRET_MIN_CHARS} characters`);
    const timestamp = headers[TIMESTAMP_HEADER];
    const signature = headers[SIGNATURE_HEADER];
    if (typeof timestamp !== "string" || typeof signature !== "string") throw new HttpError(401, "unsigned request");

    const at = /^[0-9]{1,15}$/.test(timestamp) ? Number(timestamp) * 1000 : NaN;
    const expected = Buffer.from(signWake(deps.secret, timestamp, path, body));
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(401, "bad signature");
    if (!(Math.abs(now().getTime() - at) <= TOLERANCE_MS)) throw new HttpError(401, "stale or malformed timestamp");

    const t = now().getTime();
    for (const [sig, expires] of used) if (expires <= t) used.delete(sig);
    if (used.has(signature)) throw new HttpError(401, "this signed request was already used");
    used.set(signature, t + TOLERANCE_MS);
  }

  return {
    /** The signature is checked first, so a caller without the secret learns nothing about which bots exist. */
    wake(
      owner: OwnerId,
      botId: BotId,
      req: { headers: Record<string, string | string[] | undefined>; path: string; body: Buffer },
    ): { conversationId: string } {
      verify(req.headers, req.path, req.body);
      const body = parseJson(req.body);
      if (!isRecord(body) || typeof body.message !== "string") throw new HttpError(400, "message must be a string");
      const message = body.message.trim();
      if (message === "") throw new HttpError(400, "message must not be empty");
      if (message.length > MAX_MESSAGE_CHARS) throw new HttpError(400, `a message is at most ${MAX_MESSAGE_CHARS} characters`);
      if (!deps.bots.get(owner, botId)) throw new HttpError(404, "no such bot");

      return inTransaction(deps.db, () => {
        const conversation = deps.chat.start(owner, botId);
        const job = deps.queue.enqueue({ ownerId: owner, botId, prompt: message, source: "wake", conversationId: conversation.id });
        recordAction(deps.db, { ownerId: owner, botId, action: "wake", detail: { conversationId: conversation.id, jobId: job.id } });
        return { conversationId: conversation.id };
      });
    },
  };
}

export type WakeApi = ReturnType<typeof createWakeApi>;
