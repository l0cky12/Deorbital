import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";

export type Memory = { id: number; botId: string; content: string; createdAt: string; updatedAt: string };

/** One entry is a note, not a document. */
export const MAX_ENTRY_CHARS = 500;
/** What one bot may keep in all. Past this it must forget something before it remembers more. */
export const MAX_BOT_CHARS = 20_000;

export type MemoryErrorCode = "not_found" | "invalid" | "full";
/** An expected failure. Callers can show the message. */
export class MemoryError extends Error {
  code: MemoryErrorCode;
  constructor(code: MemoryErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type Row = { id: number; bot_id: string; content: string; created_at: string; updated_at: string };
const toMemory = (r: Row): Memory => ({ id: r.id, botId: r.bot_id, content: r.content, createdAt: r.created_at, updatedAt: r.updated_at });
const COLUMNS = "id, bot_id, content, created_at, updated_at";

/** Escape LIKE wildcards so a search for "100%" finds "100%", not everything. */
const like = (word: string): string => `%${word.replace(/[\\%_]/g, "\\$&")}%`;

export function createMemories(db: DatabaseSync) {
  function clean(content: unknown): string {
    if (typeof content !== "string" || content.trim() === "") throw new MemoryError("invalid", "a memory needs some text");
    const text = content.trim();
    if (text.length > MAX_ENTRY_CHARS) throw new MemoryError("invalid", `a memory is at most ${MAX_ENTRY_CHARS} characters`);
    return text;
  }

  function used(owner: OwnerId, botId: string, exceptId = -1): number {
    const row = db
      .prepare("SELECT COALESCE(SUM(length(content)), 0) AS n FROM memories WHERE owner_id = ? AND bot_id = ? AND id <> ?")
      .get(owner, botId, exceptId) as { n: number };
    return row.n;
  }

  function checkRoom(owner: OwnerId, botId: string, text: string, exceptId?: number): void {
    if (used(owner, botId, exceptId) + text.length > MAX_BOT_CHARS) {
      throw new MemoryError("full", `this bot's memory is full (${MAX_BOT_CHARS} characters). Forget something first.`);
    }
  }

  return {
    /** Newest first. `query` keeps entries containing every word of it, ignoring case. */
    list(owner: OwnerId, botId: string, opts: { query?: string; limit?: number } = {}): Memory[] {
      const words = (opts.query ?? "").split(/\s+/).filter((w) => w !== "");
      const where = words.map(() => "AND content LIKE ? ESCAPE '\\'").join(" ");
      const rows = db
        .prepare(`SELECT ${COLUMNS} FROM memories WHERE owner_id = ? AND bot_id = ? ${where} ORDER BY id DESC LIMIT ?`)
        .all(owner, botId, ...words.map(like), opts.limit ?? -1) as Row[];
      return rows.map(toMemory);
    },

    usage(owner: OwnerId, botId: string): { usedChars: number; limitChars: number } {
      return { usedChars: used(owner, botId), limitChars: MAX_BOT_CHARS };
    },

    /** The caller has checked that the bot belongs to `owner`. */
    add(owner: OwnerId, botId: string, content: unknown): Memory {
      const text = clean(content);
      checkRoom(owner, botId, text);
      return toMemory(
        db.prepare(`INSERT INTO memories (owner_id, bot_id, content) VALUES (?, ?, ?) RETURNING ${COLUMNS}`).get(owner, botId, text) as Row,
      );
    },

    update(owner: OwnerId, id: number, content: unknown): Memory {
      const text = clean(content);
      const current = db.prepare("SELECT bot_id FROM memories WHERE owner_id = ? AND id = ?").get(owner, id) as { bot_id: string } | undefined;
      if (!current) throw new MemoryError("not_found", "no such memory");
      checkRoom(owner, current.bot_id, text, id);
      return toMemory(
        db
          .prepare(`UPDATE memories SET content = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE owner_id = ? AND id = ? RETURNING ${COLUMNS}`)
          .get(text, owner, id) as Row,
      );
    },

    /** `botId` limits the delete to one bot's memory, so a bot can only forget its own. */
    remove(owner: OwnerId, id: number, botId?: string): boolean {
      const result =
        botId === undefined
          ? db.prepare("DELETE FROM memories WHERE owner_id = ? AND id = ?").run(owner, id)
          : db.prepare("DELETE FROM memories WHERE owner_id = ? AND bot_id = ? AND id = ?").run(owner, botId, id);
      return Number(result.changes) > 0;
    },
  };
}

export type Memories = ReturnType<typeof createMemories>;
