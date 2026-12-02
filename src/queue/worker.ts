import type { DatabaseSync } from "node:sqlite";
import type { BotId } from "../bots/bots.ts";
import { ChatError, type Chat, type ConversationId, type Message } from "../chat/chat.ts";
import { inTransaction } from "../db/transaction.ts";
import type { Job, Outcome, Queue } from "./queue.ts";

const DEFAULT_TICK_MS = 1_000;

export type WorkerDeps = {
  db: DatabaseSync;
  queue: Pick<Queue, "waiting" | "claimNext" | "setConversation" | "finish">;
  chat: Pick<Chat, "start" | "update" | "messages" | "send" | "regenerate">;
  /** A bug in the worker itself. A job that fails is not one: it is finished as `failed`. */
  onError?: (err: unknown) => void;
};

/**
 * Runs the jobs on the queue. Every tick, each bot that is free starts its oldest queued job, and the bot
 * answers the job's prompt in a chat of its own. Handed-over jobs are left to the bot that asked for them.
 *
 * - A job runs like a chat message (`chat.send`), so the bot's daily cap and provider fallback apply.
 * - Nobody is at the keyboard, so every tool call waits for the owner's approval even when its rule is
 *   `allow`, the same as a woken run (`approveEveryTool`). A rule of `block` still blocks.
 * - A job's chat is opened and linked to it in one step. A job run again after a restart answers the message
 *   it already posted, and one whose reply was stored before the restart just finishes.
 * - The owner stopping the reply cancels the job. Any other error fails it, with the error as its reason.
 *
 * Call `recover` on the queue before starting. Returns a stop function. A run in progress when it is called
 * keeps going; one cut off by the process ending is requeued by the next `recover`.
 */
export function startWorker(deps: WorkerDeps, tickMs: number = DEFAULT_TICK_MS): () => void {
  const onError = deps.onError ?? ((err) => console.error("job worker:", err));

  /** The chat the job runs in: the one it already has, or a new one, named and linked in the same transaction. */
  function chatFor(job: Job): ConversationId {
    if (job.conversationId) return job.conversationId;
    return inTransaction(deps.db, () => {
      const { id } = deps.chat.start(job.ownerId, job.botId as BotId);
      if (job.title) deps.chat.update(job.ownerId, id, { title: job.title });
      if (!deps.queue.setConversation({ ownerId: job.ownerId, id: job.id, conversationId: id })) throw new Error("the job stopped before it started");
      return id;
    });
  }

  /** The bot's reply to the job's prompt, asking for it only if the chat does not hold one yet. */
  async function answer(job: Job, id: ConversationId): Promise<Message> {
    const unattended = { approveEveryTool: true };
    const last = deps.chat.messages(job.ownerId, id).at(-1);
    if (last === undefined) return (await deps.chat.send(job.ownerId, id, job.prompt, unattended)).assistant;
    if (last.role === "user") return (await deps.chat.regenerate(job.ownerId, id, unattended)).assistant;
    return last;
  }

  async function run(job: Job): Promise<void> {
    let outcome: Outcome;
    try {
      const reply = await answer(job, chatFor(job));
      outcome = reply.stopped ? { status: "cancelled" } : { status: "succeeded" };
    } catch (err) {
      if (err instanceof ChatError && err.code === "stopped") outcome = { status: "cancelled" };
      else outcome = { status: "failed", error: err instanceof Error ? err.message : String(err) };
    }
    deps.queue.finish({ ownerId: job.ownerId, id: job.id, outcome });
  }

  function tick(): void {
    for (const bot of deps.queue.waiting()) {
      try {
        const job = deps.queue.claimNext(bot);
        if (job) run(job).catch(onError);
      } catch (err) {
        onError(err);
      }
    }
  }

  tick();
  const timer = setInterval(tick, tickMs);
  return () => clearInterval(timer);
}
