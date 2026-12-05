import type { BotId, Bots } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { MAX_ENTRY_CHARS, MemoryError, type Memories, type Memory } from "../memory/memory.ts";
import { isRecord } from "../providers/types.ts";
import { HttpError } from "./http.ts";

const STATUS = { not_found: 404, invalid: 400, full: 409 } as const;

/** Run a memory call, turning "you sent something wrong" into the right status and leaving real bugs alone. */
function asRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof MemoryError) throw new HttpError(STATUS[err.code], err.message);
    throw err;
  }
}

/** The calls behind the memories section of the settings page. Each only touches the given owner's records. */
export function createMemoriesApi({ memories, bots }: { memories: Memories; bots: Pick<Bots, "get"> }) {
  return {
    /** `query` searches the bot's notes, best match first. Without one, they come newest first. */
    list(owner: OwnerId, botId: BotId, query?: string): { memories: Memory[]; usedChars: number; limitChars: number; maxEntryChars: number } {
      if (!bots.get(owner, botId)) throw new HttpError(404, "no such bot");
      return { memories: memories.list(owner, botId, { query }), ...memories.usage(owner, botId), maxEntryChars: MAX_ENTRY_CHARS };
    },

    update(owner: OwnerId, id: number, body: unknown): Memory {
      if (!isRecord(body) || typeof body.content !== "string") throw new HttpError(400, "content must be text");
      return asRequest(() => memories.update(owner, id, body.content));
    },

    remove(owner: OwnerId, id: number): { removed: number } {
      if (!memories.remove(owner, id)) throw new HttpError(404, "no such memory");
      return { removed: id };
    },
  };
}

export type MemoriesApi = ReturnType<typeof createMemoriesApi>;
