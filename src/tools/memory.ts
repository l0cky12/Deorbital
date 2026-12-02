import { MAX_ENTRY_CHARS, MemoryError, type Memories } from "../memory/memory.ts";
import type { OwnerId } from "../db/owner.ts";

const LIST_LIMIT = 20;

type Invalid = { ok: false; reason: "invalid_input"; message: string };
const invalid = (message: string): Invalid => ({ ok: false, reason: "invalid_input", message });
/** The person reads the summary in the activity log, so a cut says so and gives the full length. */
const shorten = (text: string): string => (text.length > 80 ? `${text.slice(0, 80)}… (${text.length} characters)` : text);

/**
 * The bot's own durable memory. Nothing is loaded into the prompt: the bot calls `list` (optionally with a
 * search) when it wants to recall, `remember` to save one short fact, and `forget` to drop an entry by id.
 * It only ever reaches the memories of the bot it is built for.
 */
export function createMemoryTool(memories: Memories, owner: OwnerId, botId: string) {
  return {
    risk: "local" as const,
    prepare(raw: unknown): Invalid | { ok: true; summary: string; run(): unknown } {
      const args = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      switch (args.op) {
        case "remember": {
          if (typeof args.content !== "string" || args.content.trim() === "") return invalid("content must be the text to remember");
          const content = args.content;
          return {
            ok: true,
            summary: `Remember: ${shorten(content.trim())}`,
            run: () => {
              try {
                const m = memories.add(owner, botId, content);
                return { ok: true, op: "remember", id: m.id };
              } catch (err) {
                if (err instanceof MemoryError) return { ok: false, reason: err.code, message: err.message };
                throw err;
              }
            },
          };
        }
        case "list": {
          if (args.query !== undefined && typeof args.query !== "string") return invalid("query must be text");
          const query = args.query;
          return {
            ok: true,
            summary: query ? `Search memory for: ${shorten(query)}` : "List memory",
            run: () => {
              const found = memories.list(owner, botId, { query, limit: LIST_LIMIT + 1 });
              return {
                ok: true,
                op: "list",
                memories: found.slice(0, LIST_LIMIT).map((m) => ({ id: m.id, content: m.content, savedAt: m.createdAt })),
                truncated: found.length > LIST_LIMIT,
              };
            },
          };
        }
        case "forget": {
          const id = args.id;
          if (typeof id !== "number" || !Number.isInteger(id)) return invalid("id must be the whole-number id of a memory from list");
          return {
            ok: true,
            summary: `Forget memory ${id}`,
            run: () =>
              memories.remove(owner, id, botId)
                ? { ok: true, op: "forget", id }
                : { ok: false, reason: "not_found", message: `you have no memory with id ${id}` },
          };
        }
        default:
          return invalid("op must be remember, list or forget");
      }
    },
  };
}

export const MEMORY_SPEC = {
  description: `Your durable memory across chats. Nothing is loaded for you, so call list (with an optional search query) when earlier context could matter. remember saves one short fact (at most ${MAX_ENTRY_CHARS} characters). forget deletes an entry by its id. Save only what will help later, in plain words. Your owner can see, edit and delete every entry.`,
  parameters: {
    type: "object",
    properties: {
      op: { type: "string", enum: ["remember", "list", "forget"] },
      content: { type: "string", description: "The fact to save. Only for remember." },
      query: { type: "string", description: "Words an entry must contain. Only for list. Without it, the newest entries are listed." },
      id: { type: "integer", description: "The id of the entry to delete. Only for forget." },
    },
    required: ["op"],
  },
} as const;
