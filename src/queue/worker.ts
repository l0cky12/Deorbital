import type { DatabaseSync } from "node:sqlite";
import type { BotId } from "../bots/bots.ts";
import { ChatError, type Chat, type ConversationId, type Message } from "../chat/chat.ts";
import { inTransaction } from "../db/transaction.ts";
import type { Job, Outcome, Queue } from "./queue.ts";

const DEFAULT_TICK_MS = 1_000;

export type WorkerDeps = {
  db: DatabaseSync;
  queue: Pick<Queue, "waiting" | "claimNext" | "setConversation" | "finish" | "requeue">;
  chat: Pick<Chat, "start" | "update" | "messages" | "send" | "regenerate" | "replies">;
};

/**
 * Runs the jobs on the queue. Every tick, each bot that is free starts its oldest queued job, and the bot
 * answers the job's prompt in a chat of its own. Handed-over jobs are left to the bot that asked for them.
 *
 * - A job runs like a chat message (`chat.send`), so provider fallback applies.
 * - Its tool calls are approved as the job's stored `source` says: a scheduled job follows the bot's rules,
 *   and any other source asks for every tool. The prompt has no say.
 * - A job's chat is opened and linked to it in one step. A job run again after a restart answers the message
 *   it already posted, and one whose reply was stored before the restart just finishes.
 * - The owner stopping the reply cancels the job. Any other error fails it, with the error as its reason.
 *
 * Call `recover` on the queue before starting. Returns a stop function. A run in progress when it is called
 * keeps going; one cut off by the process ending is requeued by the next `recover`.
 */
export function startWorker(deps: WorkerDeps, tickMs: number = DEFAULT_TICK_MS): () => void {
  /** A bug in the worker itself. A job that fails is not one: it is finished as `failed`. */
  const onError = (err: unknown): void => console.error("job worker:", err);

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

  /**
   * The bot's reply to the job's prompt, asking for it only if the chat does not hold one yet. A chat that already had
   * messages when the job was added (a helper's result sent to its lead) has the prompt posted by the run itself.
   * Messages the owner sent that wait behind the run are left out: they are answered on their own once it ends.
   */
  async function answer(job: Job, id: ConversationId): Promise<Message> {
    const run = { source: job.source, jobId: job.id };
    const send = async (): Promise<Message> => (await deps.chat.send(job.ownerId, id, job.prompt, run)).assistant;
    const posted = (m: Message | undefined): boolean => m?.role === "user" && m.content === job.prompt.trim();
    const held = new Set(deps.chat.replies(job.ownerId).filter((r) => r.conversationId === id && r.waiting !== undefined).map((r) => r.turn));
    const all = deps.chat.messages(job.ownerId, id).filter((m) => !held.has(m.id));
    const last = all.at(-1);
    if (last === undefined) return send();
    if (last.role === "user") return posted(last) ? (await deps.chat.regenerate(job.ownerId, id, run)).assistant : send();
    return posted(all.at(-2)) ? last : send();
  }

  async function run(job: Job): Promise<void> {
    let outcome: Outcome;
    try {
      const reply = await answer(job, chatFor(job));
      outcome = reply.stopped ? { status: "cancelled" } : { status: "succeeded" };
    } catch (err) {
      if (err instanceof ChatError && err.code === "busy") {
        deps.queue.requeue({ ownerId: job.ownerId, id: job.id }); // the chat is mid-reply: try again on a later tick
        return;
      }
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
