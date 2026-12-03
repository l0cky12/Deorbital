import type { DatabaseSync } from "node:sqlite";
import type { Bot, Bots } from "../bots/bots.ts";
import { buildPrompt } from "../chat/chat.ts";
import type { OwnerId } from "../db/owner.ts";
import type { Providers } from "../providers/providers.ts";
import { spentBefore, type ToolSet } from "../providers/types.ts";
import type { Queue } from "../queue/queue.ts";
import { sleep } from "../tools/sleep.ts";
import { CapReached, enforceCap, recordUsage } from "../usage/usage.ts";
import type { Vault } from "../vault/vault.ts";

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
  vault: Pick<Vault, "get">;
  providers: Pick<Providers, "run">;
  /** The helper's tools for the run. The caller decides what a helper may use. */
  toolsFor(owner: OwnerId, helper: Bot, signal: AbortSignal | undefined): ToolSet | undefined;
  /** How often a handoff to a busy helper checks whether the helper is free. */
  pollMs?: number;
  /** How long a handoff waits for a busy helper before it gives up. */
  waitMs?: number;
};

export type Delegation = { owner: OwnerId; from: Pick<Bot, "id" | "name">; helperId: Bot["id"]; task: string; signal?: AbortSignal };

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

  /** Only OpenRouter bots can help: the CLI drivers ignore the restricted tool set and run under their own permissions. */
  const canHelp = (owner: OwnerId, bot: Bot): boolean => opts.vault.get(owner, bot.selection.providerId)?.kind === "openrouter";
  const helpers = (owner: OwnerId, from: Pick<Bot, "id">): Bot[] => opts.bots.list(owner).filter((b) => b.id !== from.id && canHelp(owner, b));

  function checkCap(owner: OwnerId, helper: Bot, jobId?: number): void {
    try {
      enforceCap(db, owner, helper, { jobId });
    } catch (err) {
      throw err instanceof CapReached ? new HandoffError("capped", err.message) : err;
    }
  }

  return {
    /** The bots `from` may hand a task to: the owner's other OpenRouter bots. */
    helpers,

    async delegate({ owner, from, helperId, task, signal }: Delegation): Promise<{ helper: string; summary: string }> {
      const named = opts.bots.list(owner).find((b) => b.id === helperId);
      if (!named) throw new HandoffError("not_found", "that bot no longer exists");
      if (named.id === from.id) throw new HandoffError("self", "you cannot hand a task to yourself");
      if (!canHelp(owner, named)) throw new HandoffError("not_found", `${named.name} cannot take handed-over tasks`);
      checkCap(owner, named);

      const job = opts.queue.enqueue({ ownerId: owner, botId: named.id, prompt: task, source: "handoff", delegatedBy: from.id });
      const cancelled = (): HandoffError => new HandoffError("cancelled", "the handoff was cancelled before the helper finished");
      let finished = false;
      const end = (outcome: Parameters<Queue["finish"]>[0]["outcome"]): void => {
        opts.queue.finish({ ownerId: owner, id: job.id, outcome });
        finished = true;
      };

      try {
        const deadline = Date.now() + waitMs;
        for (;;) {
          if (signal?.aborted) throw cancelled();
          if (opts.queue.claim({ ownerId: owner, id: job.id })) break;
          if (Date.now() >= deadline) {
            end({ status: "cancelled" });
            throw new HandoffError("busy", `${named.name} is still busy with other work, so the task was not started`);
          }
          try {
            await sleep(pollMs, signal);
          } catch {
            throw cancelled();
          }
        }

        // The helper may have been edited, capped or deleted while the task waited.
        const helper = opts.bots.list(owner).find((b) => b.id === named.id);
        if (!helper || !canHelp(owner, helper)) {
          end({ status: "failed", error: "the helper is no longer available" });
          throw new HandoffError("not_found", `${named.name} is no longer available`);
        }
        try {
          checkCap(owner, helper, job.id);
        } catch (err) {
          if (err instanceof HandoffError) end({ status: "failed", error: err.message });
          throw err;
        }

        const reply = await opts.providers.run(owner, helper.selection, {
          prompt: buildPrompt(helper.instructions, [], framed(from.name, task)),
          cwd: helper.workspacePath,
          signal,
          tools: opts.toolsFor(owner, helper, signal),
        }, { botId: helper.id, jobId: job.id, openRouterOnly: true });
        recordUsage(db, { ownerId: owner, botId: helper.id, conversationId: `job-${job.id}`, usage: reply.usage });
        const text = reply.text.trim();
        if (text === "") {
          end({ status: "failed", error: "the helper sent an empty reply" });
          throw new HandoffError("empty_reply", `${helper.name} sent an empty reply`);
        }
        const summary = text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS - 1)}…` : text;
        end({ status: "succeeded", summary });
        return { helper: helper.name, summary };
      } catch (err) {
        // A helper run that fails part way still paid for the rounds it finished.
        const spent = spentBefore(err);
        if (spent) recordUsage(db, { ownerId: owner, botId: named.id, conversationId: `job-${job.id}`, usage: spent });
        if (err instanceof HandoffError) throw err;
        if (signal?.aborted) throw cancelled();
        console.error(`handoff to ${named.name} failed:`, err);
        if (!finished) end({ status: "failed", error: err instanceof Error ? err.message : String(err) });
        throw new HandoffError("failed", `${named.name} could not finish the task`);
      } finally {
        if (!finished) end({ status: "cancelled" });
      }
    },
  };
}

export type Handoffs = ReturnType<typeof createHandoffs>;
