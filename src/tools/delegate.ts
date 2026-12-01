import type { Bot } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { HandoffError, type Handoffs } from "../handoff/handoff.ts";
import { isRecord, type ToolDefinition } from "../providers/types.ts";

export const DELEGATE = "delegate";
const MAX_TASK_CHARS = 5000;

const invalid = (message: string) => ({ ok: false as const, reason: "invalid_input", message });

/**
 * The `delegate` tool: hand one small task to another of the owner's bots and read back its short summary.
 * The helper starts with a clean context, so the task must say everything it needs.
 */
export function createDelegateTool(
  handoffs: Pick<Handoffs, "delegate">,
  helpers: Pick<Bot, "id" | "name">[],
  who: { owner: OwnerId; bot: Pick<Bot, "id" | "name">; signal?: AbortSignal },
): { definition: ToolDefinition; gated: { risk: "local"; prepare(raw: unknown): ReturnType<typeof invalid> | { ok: true; summary: string; run(): Promise<unknown> } } } {
  const names = helpers.map((h) => h.name);
  return {
    definition: {
      name: DELEGATE,
      description:
        "Hand one small task to another bot and wait for its short summary. The helper starts with no knowledge of this chat, " +
        "so write the task so it makes sense alone. It cannot hand the task on. " +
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
    gated: {
      risk: "local", // the helper's own tool calls go through its own approval rules
      prepare(raw) {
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
          async run() {
            try {
              const { helper, summary } = await handoffs.delegate({ owner: who.owner, from: who.bot, helperId: target.id, task: task.trim(), signal: who.signal });
              return { ok: true, helper, summary };
            } catch (err) {
              if (err instanceof HandoffError) return { ok: false, reason: err.code, message: err.message };
              throw err;
            }
          },
        };
      },
    },
  };
}
