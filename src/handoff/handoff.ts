import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Bot, Bots } from "../bots/bots.ts";
import { buildPrompt, type ConversationId } from "../chat/chat.ts";
import type { OwnerId } from "../db/owner.ts";
import { inTransaction } from "../db/transaction.ts";
import type { Providers } from "../providers/providers.ts";
import { spentBefore, type ToolSet, type Usage } from "../providers/types.ts";
import type { Job, JobStatus, Outcome, Queue } from "../queue/queue.ts";
import { sleep } from "../tools/sleep.ts";
import { recordUsage } from "../usage/usage.ts";
import type { Vault } from "../vault/vault.ts";

export const MAX_SUMMARY_CHARS = 2000;
const MAX_TASK_ECHO_CHARS = 300;
const DEFAULT_POLL_MS = 200;
const DEFAULT_WAIT_MS = 10 * 60_000;
export const INTERRUPTED = "interrupted by restart";

/** The caps on helpers. Set by the app's configuration, and the defaults when it sets none. */
export type HandoffLimits = {
  /** How many bots deep a chain may go: 2 lets a lead hand a task to a helper and that helper hand a part on, and no further. */
  maxDepth: number;
  /** How many handed-over tasks one bot may have unfinished at once. */
  maxParallel: number;
  /** What the helpers of one lead turn may spend together, in US dollars as the provider reports it. */
  budgetUsd: number;
  /** The same cap in tokens, for a provider that reports tokens and no cost. Whichever cap is reached first stops the helpers. */
  budgetTokens: number;
};
export const DEFAULT_LIMITS: HandoffLimits = { maxDepth: 2, maxParallel: 4, budgetUsd: 1, budgetTokens: 500_000 };

export type HandoffErrorCode = "not_found" | "self" | "empty_reply" | "too_deep" | "too_many" | "over_budget" | "finished";

/** An expected failure. The message is safe to show the bot that asked. */
export class HandoffError extends Error {
  code: HandoffErrorCode;
  constructor(code: HandoffErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Where a helper's run sits: its own job, how deep it is, and the chain it belongs to. A helper hands tasks on from here. */
export type DelegationContext = { jobId: number; depth: number; treeId: string };

export type HandoffOptions = {
  queue: Pick<Queue, "enqueue" | "claim" | "finish" | "get" | "failDelegated" | "failUnstarted">;
  bots: Pick<Bots, "list">;
  vault: Pick<Vault, "get">;
  providers: Pick<Providers, "run">;
  /** The helper's tools for the run. The caller decides what a helper may use. */
  toolsFor(owner: OwnerId, helper: Bot, signal: AbortSignal | undefined, at: DelegationContext): ToolSet | undefined;
  /** How often a handoff to a busy helper checks whether the helper is free. */
  pollMs?: number;
  /** How long a handoff waits for a busy helper before it gives up. */
  waitMs?: number;
  limits?: Partial<HandoffLimits>;
};

export type Delegation = {
  owner: OwnerId;
  from: Pick<Bot, "id" | "name">;
  helperId: Bot["id"];
  task: string;
  /** The chat to tell when the job ends. Without one nobody is told, and the asker reads the job itself. */
  conversationId?: string;
  /** The helper run that is handing this task on, or absent for a lead. */
  parent?: DelegationContext;
  /** The chain this belongs to, for the spending cap. A lead passes one per turn, and a helper's is its parent's. */
  treeId?: string;
};

/** What the asker is told about one job. `result` is set once it succeeded, `error` once it failed. */
export type JobReport = { jobId: number; helper: string; state: JobStatus; result?: string; error?: string };

type DelegationRow = { job_id: number; lead_bot_id: string; lead_conversation_id: string | null; parent_job_id: number | null; tree_id: string; depth: number };
type Live = { owner: OwnerId; tree: string; controller: AbortController; stoppedFor?: string; finished: Promise<void> };

const UNFINISHED = "('queued', 'running', 'awaiting_approval')";

const framed = (from: string, task: string): string =>
  `Another bot, ${from}, handed you this task. Do it, then reply with a short summary of the result, at most about 150 words. ` +
  `Your reply is all ${from} will see, so put the answer in it.\n\nTask:\n${task}`;

/**
 * One bot hands a task to another of its owner's bots, gets a job id at once, and reads or is told the short summary later.
 *
 * - The task is a job on the helper's line in the ordinary queue, so a busy helper finishes what it has first. Helpers on
 *   different bots run at the same time.
 * - The helper starts clean: its own instructions and the task, with no chat history and nothing the asker
 *   knows. Its transcript is not kept. Only the summary goes back.
 * - When the job ends, the asker's chat gets a message with the result, queued as a job on the asker's line like any other
 *   message from outside, so the asker answers it once it is free.
 * - A job a helper hands on is one level deeper. A chain stops at `maxDepth`, and a lead may have `maxParallel` unfinished
 *   jobs. The helpers of one lead turn share one spending cap: when it is reached they stop and later tasks are refused.
 * - A job's helper run lives only in this process. Call `interrupted` once at startup: it fails what a restart cut off.
 * - The helper's usage is recorded against the helper.
 */
export function createHandoffs(db: DatabaseSync, opts: HandoffOptions) {
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  const limits: HandoffLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const live = new Map<number, Live>();

  /** Only OpenRouter bots can help: the CLI drivers ignore the restricted tool set and run under their own permissions. */
  const canHelp = (owner: OwnerId, bot: Bot): boolean => opts.vault.get(owner, bot.selection.providerId)?.kind === "openrouter";
  const helpers = (owner: OwnerId, from: Pick<Bot, "id">): Bot[] => opts.bots.list(owner).filter((b) => b.id !== from.id && canHelp(owner, b));
  const nameOf = (owner: OwnerId, botId: string): string => opts.bots.list(owner).find((b) => b.id === botId)?.name ?? "a bot that was deleted";

  const delegationOf = (owner: OwnerId, jobId: number): DelegationRow | undefined =>
    db.prepare("SELECT * FROM delegations WHERE owner_id = ? AND job_id = ?").get(owner, jobId) as DelegationRow | undefined;

  function spentBy(owner: OwnerId, tree: string): { tokens: number; costUsd: number } {
    const row = db
      .prepare("SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens, COALESCE(SUM(cost_usd), 0) AS cost FROM delegations WHERE owner_id = ? AND tree_id = ?")
      .get(owner, tree) as { tokens: number; cost: number };
    return { tokens: row.tokens, costUsd: row.cost };
  }
  const overBudget = (owner: OwnerId, tree: string): boolean => {
    const spent = spentBy(owner, tree);
    return spent.costUsd >= limits.budgetUsd - 1e-9 || spent.tokens >= limits.budgetTokens; // dollar sums are floats: 0.01 + 0.09 stores as 0.0999…
  };

  /** Stop every unfinished job of a chain, and say why, so each one fails with the reason. */
  function stopTree(owner: OwnerId, tree: string, reason: string): void {
    for (const entry of live.values()) {
      if (entry.owner !== owner || entry.tree !== tree || entry.controller.signal.aborted) continue; // one already stopped keeps its first reason
      entry.stoppedFor ??= reason;
      entry.controller.abort();
    }
  }

  /**
   * Ask a job to stop. Its run ends the job as cancelled. A job no run here holds is cancelled directly. `signal` ends the wait for
   * the run to wind down, so two jobs that cancel each other cannot wait on each other forever.
   */
  function stop(owner: OwnerId, jobId: number, signal?: AbortSignal): Promise<void> {
    const entry = live.get(jobId);
    if (!entry) {
      opts.queue.finish({ ownerId: owner, id: jobId, outcome: { status: "cancelled" } });
      return Promise.resolve();
    }
    entry.controller.abort();
    if (!signal) return entry.finished;
    if (signal.aborted) return Promise.resolve();
    return Promise.race([entry.finished, new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))]);
  }

  /** Tell the asker a job ended, by queueing a message in its chat. A chat that is gone, or none, means nobody to tell. */
  function notify(owner: OwnerId, d: DelegationRow, job: Job): void {
    if (d.lead_conversation_id === null) return;
    const task = job.prompt.length > MAX_TASK_ECHO_CHARS ? `${job.prompt.slice(0, MAX_TASK_ECHO_CHARS - 1)}…` : job.prompt;
    const helper = nameOf(owner, job.botId);
    const body = job.status === "succeeded" ? `Result:\n${job.summary ?? ""}` : `It failed: ${job.error ?? "no reason given"}`;
    const prompt = `Job ${job.id} is done. ${helper} ${job.status === "succeeded" ? "finished" : "could not finish"} the task you handed over.\n\nTask: ${task}\n\n${body}`;
    try {
      opts.queue.enqueue({ ownerId: owner, botId: d.lead_bot_id, prompt, source: "wake", conversationId: d.lead_conversation_id as ConversationId });
    } catch (err) {
      console.error(`could not tell ${d.lead_bot_id} that job ${job.id} ended:`, err);
    }
  }

  /** End a job once, then tell the asker, and let go of the jobs it handed on: nobody is left to read them. */
  function settle(owner: OwnerId, jobId: number, outcome: Outcome): void {
    const job =
      opts.queue.finish({ ownerId: owner, id: jobId, outcome }) ??
      (outcome.status === "failed" ? opts.queue.failUnstarted({ ownerId: owner, id: jobId, error: outcome.error }) : null); // it failed before it ever started
    const children = db.prepare(`SELECT d.job_id FROM delegations d JOIN jobs j ON j.id = d.job_id WHERE d.parent_job_id = ? AND j.status IN ${UNFINISHED}`).all(jobId) as { job_id: number }[];
    for (const child of children) void stop(owner, child.job_id);
    const d = delegationOf(owner, jobId);
    if (job && d && outcome.status !== "cancelled") notify(owner, d, job);
  }

  /** The helper's run: wait its turn on the line, run it, and return how it ended. The job has not started when this begins. */
  async function execute(owner: OwnerId, job: Job, d: DelegationRow, from: Pick<Bot, "id" | "name">, entry: Live): Promise<Outcome> {
    const { signal } = entry.controller;
    const cancelled = (): Outcome => (entry.stoppedFor ? { status: "failed", error: entry.stoppedFor } : { status: "cancelled" });
    const named = opts.bots.list(owner).find((b) => b.id === job.botId);
    if (!named) return { status: "failed", error: "that bot no longer exists" };

    const deadline = Date.now() + waitMs;
    while (!opts.queue.claim({ ownerId: owner, id: job.id })) {
      if (signal.aborted) return cancelled();
      if (Date.now() >= deadline) return { status: "failed", error: `${named.name} is still busy with other work, so the task was not started` };
      try {
        await sleep(pollMs, signal);
      } catch {
        return cancelled();
      }
    }

    // The helper may have been edited or deleted while the task waited.
    const helper = opts.bots.list(owner).find((b) => b.id === named.id);
    if (!helper || !canHelp(owner, helper)) return { status: "failed", error: `${named.name} is no longer available` };

    let counted = false;
    const charge = (usage: Usage | undefined): void => {
      if (!usage) return;
      db.prepare("UPDATE delegations SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cost_usd = cost_usd + ? WHERE job_id = ?").run(
        usage.inputTokens ?? 0,
        usage.outputTokens ?? 0,
        usage.costUsd ?? 0,
        job.id,
      );
      if (overBudget(owner, d.tree_id)) stopTree(owner, d.tree_id, "the spending limit for these helpers was reached");
    };
    try {
      const reply = await opts.providers.run(owner, helper.selection, {
        prompt: buildPrompt(helper.instructions, [], framed(from.name, job.prompt)),
        cwd: helper.workspacePath,
        signal,
        tools: opts.toolsFor(owner, helper, signal, { jobId: job.id, depth: d.depth, treeId: d.tree_id }),
        onUsage: (usage) => {
          counted = true;
          charge(usage);
        },
      }, { botId: helper.id, jobId: job.id, openRouterOnly: true, backup: helper.backup });
      recordUsage(db, { ownerId: owner, botId: helper.id, conversationId: `job-${job.id}`, usage: reply.usage });
      if (!counted) charge(reply.usage); // a run with no rounds to report (one answer, or a CLI driver) is counted once it ends
      if (signal.aborted && !entry.stoppedFor) return cancelled(); // the asker cancelled it, so the answer is not wanted. One that finished when the cap hit is kept
      const text = reply.text.trim();
      if (text === "") return { status: "failed", error: `${helper.name} sent an empty reply` };
      return { status: "succeeded", summary: text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS - 1)}…` : text };
    } catch (err) {
      // A helper run that fails part way still paid for the rounds it finished.
      const spent = spentBefore(err);
      if (spent) {
        recordUsage(db, { ownerId: owner, botId: helper.id, conversationId: `job-${job.id}`, usage: spent });
        if (!counted) charge(spent);
      }
      if (signal.aborted) return cancelled();
      console.error(`handoff to ${helper.name} failed:`, err);
      return { status: "failed", error: `${helper.name} could not finish the task` };
    }
  }

  const reportOf = (owner: OwnerId, job: Job): JobReport => ({
    jobId: job.id,
    helper: nameOf(owner, job.botId),
    state: job.status,
    ...(job.status === "succeeded" ? { result: job.summary ?? "" } : {}),
    ...(job.status === "failed" ? { error: job.error ?? "" } : {}),
  });

  /** A job this bot handed over. Another bot's job, and one that does not exist, look the same. */
  function ownJob(owner: OwnerId, from: Pick<Bot, "id">, jobId: number): Job {
    const job = Number.isInteger(jobId) ? opts.queue.get(owner, jobId) : null;
    if (!job || job.delegatedBy !== from.id || !delegationOf(owner, job.id)) throw new HandoffError("not_found", `you have no job ${jobId}`);
    return job;
  }

  return {
    /** The bots `from` may hand a task to: the owner's other OpenRouter bots. */
    helpers,

    /**
     * Start a task and return its job id and a promise that settles when the job ends. The tool gives the asker the id and
     * drops the promise. Throws `HandoffError` for a task that is refused, and then nothing was started.
     */
    start({ owner, from, helperId, task, conversationId, parent, treeId }: Delegation): { jobId: number; helper: string; finished: Promise<void> } {
      const named = opts.bots.list(owner).find((b) => b.id === helperId);
      if (!named) throw new HandoffError("not_found", "that bot no longer exists");
      if (named.id === from.id) throw new HandoffError("self", "you cannot hand a task to yourself");
      if (!canHelp(owner, named)) throw new HandoffError("not_found", `${named.name} cannot take handed-over tasks`);

      const depth = (parent?.depth ?? 0) + 1;
      if (depth > limits.maxDepth) {
        throw new HandoffError("too_deep", `tasks can be handed on at most ${limits.maxDepth} levels deep, so do this part yourself`);
      }
      const tree = parent?.treeId ?? treeId ?? randomUUID();
      const open = (db.prepare(`SELECT count(*) AS n FROM jobs WHERE owner_id = ? AND delegated_by = ? AND status IN ${UNFINISHED}`).get(owner, from.id) as { n: number }).n;
      if (open >= limits.maxParallel) {
        throw new HandoffError("too_many", `you already have ${open} handed-over jobs unfinished, the most allowed. Wait for one to finish, or cancel one`);
      }
      if (overBudget(owner, tree)) throw new HandoffError("over_budget", "the spending limit for your helpers on this task is reached, so nothing more was started");

      const job = inTransaction(db, () => {
        const created = opts.queue.enqueue({ ownerId: owner, botId: named.id, prompt: task, source: "handoff", delegatedBy: from.id });
        db.prepare(
          "INSERT INTO delegations (job_id, owner_id, lead_bot_id, lead_conversation_id, parent_job_id, tree_id, depth) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(created.id, owner, from.id, conversationId ?? null, parent?.jobId ?? null, tree, depth);
        return created;
      });
      const entry = { owner, tree, controller: new AbortController() } as Live;
      live.set(job.id, entry);
      entry.finished = (async () => {
        let outcome: Outcome = { status: "cancelled" };
        try {
          outcome = await execute(owner, job, delegationOf(owner, job.id)!, from, entry);
        } catch (err) {
          console.error(`handoff to ${named.name} failed:`, err);
          outcome = { status: "failed", error: `${named.name} could not finish the task` };
        } finally {
          live.delete(job.id);
          settle(owner, job.id, outcome);
        }
      })();
      return { jobId: job.id, helper: named.name, finished: entry.finished };
    },

    /**
     * Where one of `from`'s jobs stands. With `waitMs` it first waits that long for the job to end. A helper has no chat to be
     * told in, so this is how it reads a job it handed on.
     */
    async status(owner: OwnerId, from: Pick<Bot, "id">, jobId: number, wait: { waitMs?: number; signal?: AbortSignal } = {}): Promise<JobReport> {
      let job = ownJob(owner, from, jobId);
      const until = Date.now() + (wait.waitMs ?? 0);
      while (["queued", "running", "awaiting_approval"].includes(job.status) && Date.now() < until && !wait.signal?.aborted) {
        await sleep(Math.min(pollMs, Math.max(until - Date.now(), 0)), wait.signal).catch(() => undefined);
        job = ownJob(owner, from, jobId);
      }
      return reportOf(owner, job);
    },

    /** Stop one of `from`'s jobs, and the jobs it handed on. It is cancelled by the time this returns. */
    async cancel(owner: OwnerId, from: Pick<Bot, "id">, jobId: number, signal?: AbortSignal): Promise<JobReport> {
      const job = ownJob(owner, from, jobId);
      if (!["queued", "running", "awaiting_approval"].includes(job.status)) {
        throw new HandoffError("finished", `job ${job.id} already ${job.status === "succeeded" ? "succeeded" : job.status}, so there is nothing to cancel`);
      }
      await stop(owner, job.id, signal);
      return reportOf(owner, ownJob(owner, from, jobId));
    },

    /**
     * Call once at startup, before the queue recovers. A helper run lives in the process that started it, so each unfinished
     * job fails as interrupted, and its asker is told like for any other failure. Returns how many.
     */
    interrupted(): number {
      const jobs = opts.queue.failDelegated(INTERRUPTED);
      for (const job of jobs) {
        const d = delegationOf(job.ownerId, job.id);
        if (d) notify(job.ownerId, d, job);
      }
      return jobs.length;
    },
  };
}

export type Handoffs = ReturnType<typeof createHandoffs>;
