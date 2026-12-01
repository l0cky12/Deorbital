import type { DatabaseSync } from "node:sqlite";
import type { BotId } from "../bots/bots.ts";
import type { ConversationId } from "../chat/chat.ts";
import type { OwnerId } from "../db/owner.ts";

export type SearchHit = {
  conversationId: ConversationId;
  botId: BotId;
  /** The best-matching message in the conversation. */
  messageId: number;
  role: "user" | "assistant";
  createdAt: string;
  /** Text around the match. Matched words sit between MARK_START and MARK_END. */
  snippet: string;
};

/** Control characters that cannot occur in a typed message, so the page can find the matches without HTML. */
export const MARK_START = "\u0001";
export const MARK_END = "\u0002";

const MAX_CONVERSATIONS = 20;
/** Messages read per search. A few hundred is enough to find 20 distinct conversations in a ranked list. */
const MESSAGE_WINDOW = 300;
const MAX_TERMS = 12;

/**
 * Turn what a person typed into an FTS5 query: every word must appear (any order), and the last word also
 * matches as a prefix so results narrow while typing. Each word is quoted, so punctuation and words like
 * AND or NEAR are searched for, never read as query syntax. Returns null when there is nothing to search for.
 */
export function toMatchQuery(text: string): string | null {
  const words = text.match(/[\p{L}\p{N}]+/gu)?.slice(0, MAX_TERMS);
  if (!words) return null;
  return words.map((w, i) => `"${w}"${i === words.length - 1 ? "*" : ""}`).join(" ");
}

type Row = {
  message_id: number;
  conversation_id: string;
  bot_id: string;
  role: "user" | "assistant";
  created_at: string;
  snippet: string;
};

export function createSearch(db: DatabaseSync) {
  return {
    /** Conversations with a matching message, best match first, one hit per conversation. */
    search(owner: OwnerId, text: string): SearchHit[] {
      const match = toMatchQuery(text);
      if (!match) return [];
      const rows = db
        .prepare(
          `SELECT s.rowid AS message_id, s.conversation_id, c.bot_id, m.role, m.created_at,
                  snippet(message_search, 0, ?, ?, '…', 16) AS snippet
             FROM message_search s
             JOIN messages m ON m.id = s.rowid
             JOIN conversations c ON c.id = s.conversation_id AND c.owner_id = s.owner_id
            WHERE message_search MATCH ? AND s.owner_id = ?
            ORDER BY s.rank
            LIMIT ?`,
        )
        .all(MARK_START, MARK_END, match, owner, MESSAGE_WINDOW) as Row[];
      const hits = new Map<string, SearchHit>();
      for (const r of rows) {
        if (hits.has(r.conversation_id)) continue;
        hits.set(r.conversation_id, {
          conversationId: r.conversation_id as ConversationId,
          botId: r.bot_id as BotId,
          messageId: r.message_id,
          role: r.role,
          createdAt: r.created_at,
          snippet: r.snippet,
        });
        if (hits.size === MAX_CONVERSATIONS) break;
      }
      return [...hits.values()];
    },

    /** Throw the index away and build it again from the stored messages. Returns how many were indexed. */
    rebuild(): number {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("DELETE FROM message_search");
        const { changes } = db.prepare(
          "INSERT INTO message_search (rowid, body, owner_id, conversation_id) SELECT id, content, owner_id, conversation_id FROM messages",
        ).run();
        db.exec("COMMIT");
        return Number(changes);
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

export type Search = ReturnType<typeof createSearch>;
