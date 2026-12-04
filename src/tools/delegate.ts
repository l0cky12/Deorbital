import { randomUUID } from "node:crypto";
import type { Bot } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { HandoffError, type DelegationContext, type Handoffs } from "../handoff/handoff.ts";
import { isRecord, type ToolDefinition } from "../providers/types.ts";

export const DELEGATE = "delegate";
export const JOB_STATUS = "job_status";
export const JOB_CANCEL = "job_cancel";
const MAX_TASK_CHARS = 5000;
const MAX_WAIT_SECONDS = 60;

type Prepared = { ok: false; reason: string; message: string } | { ok: true; summary: string; run(): Promise<unknown> };
type Gated = { risk: "local"; ruleTool: typeof DELEGATE; ownJobs?: true; prepare(raw: unknown): Prepared };

const invalid = (message: string): Prepared => ({ ok: false, reason: "invalid_input", message });

/** An expected refusal is a result the model reads. Anything else is a bug, and goes up to be logged. */
async function reply(run: () => Record<string, unknown> | Promise<Record<string, unknown>>): Promise<unknown> {
  try {
    return { ok: true, ...(await run()) };
  } catch (err) {
    if (err instanceof HandoffError) return { ok: false, reason: err.code, message: err.message };
    throw err;
  }
}

/**
 * The tools for handing work to other bots: `delegate` starts a task and returns a job id at once, `job_status` reads a job, and
 * `job_cancel` stops one. They share one rule name, `delegate`, so one setting covers all three.
 * The helper starts with a clean context, so the task must say everything it needs.
 * `parent` is set when the bot is itself a helper: its tasks go one level deeper, in the same chain.
 */
export function createDelegateTools(
  handoffs: Pick<Handoffs, "start" | "status" | "cancel">,
  helpers: Pick<Bot, "id" | "name">[],
  who: { owner: OwnerId; bot: Pick<Bot, "id" | "name">; conversationId?: string; parent?: DelegationContext; signal?: AbortSignal },
): { definition: ToolDefinition; gated: Gated }[] {
  const names = helpers.map((h) => h.name);
  const treeId = who.parent?.treeId ?? randomUUID(); // everything one lead turn starts shares one spending cap
  const gated = (prepare: Gated["prepare"], ownJobs?: true): Gated => ({ risk: "local", ruleTool: DELEGATE, ownJobs, prepare }); // the helper's own tool calls go through its own approval rules

  const jobArg = (raw: unknown): number | undefined => (isRecord(raw) && typeof raw.jobId === "number" && Number.isInteger(raw.jobId) ? raw.jobId : undefined);

  return [
    {
      definition: {
        name: DELEGATE,
        description:
          "Hand one small task to another bot. It starts at once and you get a job id back, so you can keep working and hand out more tasks. " +
          "When the job ends its result arrives as a new message in this chat. You can also read it with job_status, or stop it with job_cancel. " +
          "The helper starts with no knowledge of this chat, so write the task so it makes sense alone. " +
          `Your helpers:\n${helpers.map((h) => `- ${h.name}`).join("\n")}`,
        parameters: {
          type: "object",
          properties: {
            bot: { type: "string", enum: names, description: "Which helper." },
            task: { type: "string", description: `What to do, in plain words. At most ${MAX_TASK_CHARS} characters.` },
          },
          required: ["bot", "task"],
        },
      },
      gated: gated((raw) => {
        if (!isRecord(raw)) return invalid("expected an object with bot and task");
        const { bot, task } = raw;
        const target = typeof bot === "string" ? helpers.find((h) => h.name === bot) : undefined;
        if (!target) return invalid(`bot must be one of: ${names.join(", ")}`);
        if (typeof task !== "string" || task.trim() === "" || task.length > MAX_TASK_CHARS) {
          return invalid(`task must be 1 to ${MAX_TASK_CHARS} characters`);
        }
        return {
          ok: true,
          summary: `Hand a task to ${target.name}: ${task.trim()}`, // the whole task, so an approval is never given for text you cannot read
          run: () =>
            reply(() => {
              const { jobId, helper } = handoffs.start({ owner: who.owner, from: who.bot, helperId: target.id, task: task.trim(), conversationId: who.conversationId, parent: who.parent, treeId });
              return { jobId, helper };
            }),
        };
      }),
    },
    {
      definition: {
        name: JOB_STATUS,
        description:
          "Check a job you handed over: its state (queued, running, succeeded, failed or cancelled) and, once it ends, its result or error. " +
          `Set waitSeconds (up to ${MAX_WAIT_SECONDS}) to wait for it to end first. You are sent a message when a job ends, so you do not need to poll.`,
        parameters: {
          type: "object",
          properties: {
            jobId: { type: "integer", description: "The job id delegate returned." },
            waitSeconds: { type: "integer", minimum: 0, maximum: MAX_WAIT_SECONDS, description: "How long to wait for the job to end. Default 0." },
          },
          required: ["jobId"],
        },
      },
      gated: gated((raw) => {
        const jobId = jobArg(raw);
        if (jobId === undefined) return invalid("jobId must be a whole number");
        const wait = (raw as Record<string, unknown>).waitSeconds ?? 0;
        if (typeof wait !== "number" || !Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) return invalid(`waitSeconds must be 0 to ${MAX_WAIT_SECONDS}`);
        return { ok: true, summary: `Check job ${jobId}`, run: () => reply(() => handoffs.status(who.owner, who.bot, jobId, { waitMs: wait * 1000, signal: who.signal })) };
      }, true),
    },
    {
      definition: {
        name: JOB_CANCEL,
        description: "Stop a job you handed over, and any task it handed on. Does nothing to a job that already ended.",
        parameters: { type: "object", properties: { jobId: { type: "integer", description: "The job id delegate returned." } }, required: ["jobId"] },
      },
      gated: gated((raw) => {
        const jobId = jobArg(raw);
        if (jobId === undefined) return invalid("jobId must be a whole number");
        return { ok: true, summary: `Cancel job ${jobId}`, run: () => reply(() => handoffs.cancel(who.owner, who.bot, jobId, who.signal)) };
      }, true),
    },
  ];
}
