import type { DatabaseSync } from "node:sqlite";
import type { Bot, Bots } from "../bots/bots.ts";
import { buildPrompt } from "../chat/chat.ts";
import type { OwnerId } from "../db/owner.ts";
import type { Providers } from "../providers/providers.ts";
import type { ToolSet } from "../providers/types.ts";
import type { Queue } from "../queue/queue.ts";
import { sleep } from "../tools/sleep.ts";
import { CapReached, enforceCap, recordUsage } from "../usage/usage.ts";

export const MAX_SUMMARY_CHARS = 2000;
const DEFAULT_POLL_MS = 200;
const DEFAULT_WAIT_MS = 10 * 60_000;

export type HandoffErrorCode = "not_found" | "self" | "capped" | "busy" | "empty_reply" | "failed" | "cancelled";

/** An expected failure. The message is safe to show the bot that asked. */
export class HandoffError extends Error {
  code: HandoffErrorCode;
  constructor(code: HandoffErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type HandoffOptions = {
  queue: Pick<Queue, "enqueue" | "claim" | "finish">;
  bots: Pick<Bots, "list">;
  providers: Pick<Providers, "run">;
  /** The helper's tools for the run. The caller decides what a helper may use. */
  toolsFor(owner: OwnerId, helper: Bot, signal: AbortSignal | undefined): ToolSet | undefined;
  /** How often a handoff to a busy helper checks whether the helper is free. */
  pollMs?: number;
  /** How long a handoff waits for a busy helper before it gives up. */
  waitMs?: number;
};

export type Delegation = { owner: OwnerId; from: Pick<Bot, "id" | "name">; helperName: string; task: string; signal?: AbortSignal };

const framed = (from: string, task: string): string =>
  `Another bot, ${from}, handed you this task. Do it, then reply with a short summary of the result, at most about 150 words. ` +
  `Your reply is all ${from} will see, so put the answer in it.\n\nTask:\n${task}`;

/**
 * One bot hands a task to another of its owner's bots and waits for a short summary.
 *
 * - The task is a job on the helper's line in the ordinary queue, so a busy helper finishes what it has first.
 * - The helper starts clean: its own instructions and the task, with no chat history and nothing the asker
 *   knows. Its transcript is not kept. Only the summary goes back.
 * - The helper's usage counts against its own daily cap.
 */
export function createHandoffs(db: DatabaseSync, opts: HandoffOptions) {
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;

  const helpers = (owner: OwnerId, from: Pick<Bot, "id">): Bot[] => opts.bots.list(owner).filter((b) => b.id !== from.id);

  return {
    /** The bots `from` may hand a task to: all of its owner's other bots. */
    helpers,

    async delegate({ owner, from, helperName, task, signal }: Delegation): Promise<{ helper: string; summary: string }> {
      const helper = opts.bots.list(owner).find((b) => b.name === helperName);
      if (!helper) throw new HandoffError("not_found", `you have no bot named ${helperName}`);
      if (helper.id === from.id) throw new HandoffError("self", "you cannot hand a task to yourself");
      try {
        enforceCap(db, owner, helper);
      } catch (err) {
        throw err instanceof CapReached ? new HandoffError("capped", err.message) : err;
      }

      const job = opts.queue.enqueue({ ownerId: owner, botId: helper.id, prompt: task, delegatedBy: from.id });
      const cancel = (): never => {
        opts.queue.finish({ ownerId: owner, id: job.id, outcome: { status: "cancelled" } });
        throw new HandoffError("cancelled", "the handoff was cancelled before the helper finished");
      };

      const deadline = Date.now() + waitMs;
      while (!opts.queue.claim({ ownerId: owner, id: job.id })) {
        if (signal?.aborted) cancel();
        if (Date.now() >= deadline) {
          opts.queue.finish({ ownerId: owner, id: job.id, outcome: { status: "cancelled" } });
          throw new HandoffError("busy", `${helper.name} is still busy with other work, so the task was not started`);
        }
        try {
          await sleep(pollMs, signal);
        } catch {
          cancel();
        }
      }

      let finished = false;
      try {
        const reply = await opts.providers.run(owner, helper.selection, {
          prompt: buildPrompt(helper.instructions, [], framed(from.name, task)),
          cwd: helper.workspacePath,
          signal,
          tools: opts.toolsFor(owner, helper, signal),
        });
        recordUsage(db, { ownerId: owner, botId: helper.id, conversationId: `job-${job.id}`, usage: reply.usage });
        const text = reply.text.trim();
        if (text === "") {
          opts.queue.finish({ ownerId: owner, id: job.id, outcome: { status: "failed", error: "the helper sent an empty reply" } });
          finished = true;
          throw new HandoffError("empty_reply", `${helper.name} sent an empty reply`);
        }
        const summary = text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS - 1)}…` : text;
        opts.queue.finish({ ownerId: owner, id: job.id, outcome: { status: "succeeded", summary } });
        finished = true;
        return { helper: helper.name, summary };
      } catch (err) {
        if (err instanceof HandoffError) throw err;
        if (signal?.aborted) {
          opts.queue.finish({ ownerId: owner, id: job.id, outcome: { status: "cancelled" } });
          finished = true;
          throw new HandoffError("cancelled", "the handoff was cancelled before the helper finished");
        }
        console.error(`handoff to ${helper.name} failed:`, err);
        opts.queue.finish({ ownerId: owner, id: job.id, outcome: { status: "failed", error: err instanceof Error ? err.message : String(err) } });
        finished = true;
        throw new HandoffError("failed", `${helper.name} could not finish the task`);
      } finally {
        if (!finished) opts.queue.finish({ ownerId: owner, id: job.id, outcome: { status: "cancelled" } });
      }
    },
  };
}

export type Handoffs = ReturnType<typeof createHandoffs>;
