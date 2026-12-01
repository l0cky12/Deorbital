import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BotId, Bots } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { createAboutMe } from "../profile/about-me.ts";
import type { Providers } from "../providers/providers.ts";
import type { Toolbox } from "../tools/toolbox.ts";

export type ConversationId = string & { readonly __brand: "ConversationId" };
export type Role = "user" | "assistant";
export type Message = { id: number; role: Role; content: string; createdAt: string };
export type Conversation = {
  id: ConversationId;
  botId: BotId;
  createdAt: string;
  /** The name the user gave it, or null. */
  title: string | null;
  preview: string | null;
  archived: boolean;
};

export type ChatErrorCode = "not_found" | "busy" | "invalid" | "empty_reply";
/** An expected failure. Callers can show the message. */
export class ChatError extends Error {
  code: ChatErrorCode;
  constructor(code: ChatErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const MAX_MESSAGE_CHARS = 20_000;
const MAX_TITLE_CHARS = 200;
/** Older turns are dropped from the prompt past this, so a long chat keeps working. They stay stored. */
const MAX_HISTORY_CHARS = 60_000;

/**
 * The single prompt a driver receives: what the owner wrote about themselves, the bot's instructions, as much
 * recent conversation as fits, then the new message. Providers keep no session, so every reply is built from what is stored.
 */
export function buildPrompt(
  instructions: string,
  history: Pick<Message, "role" | "content">[],
  message: string,
  aboutMe = "",
): string {
  const turns = history.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`);
  const kept: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    used += turns[i]!.length;
    if (used > MAX_HISTORY_CHARS) break;
    kept.unshift(turns[i]!);
  }
  return [
    aboutMe.trim() === "" ? "" : `About the person you are talking to:\n${aboutMe.trim()}`,
    instructions.trim(),
    kept.length > 0 ? `Conversation so far:\n${kept.join("\n\n")}\n\nThe user's new message:` : "",
    message,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

type MessageRow = { id: number; role: Role; content: string; created_at: string };

export function createChat(
  db: DatabaseSync,
  bots: Pick<Bots, "get">,
  providers: Pick<Providers, "run">,
  toolbox?: Pick<Toolbox, "forBot">,
) {
  const busy = new Set<ConversationId>();
  const aboutMe = createAboutMe(db);

  function conversation(owner: OwnerId, id: ConversationId): { botId: BotId } {
    const row = db.prepare("SELECT bot_id FROM conversations WHERE owner_id = ? AND id = ?").get(owner, id) as
      | { bot_id: string }
      | undefined;
    if (!row) throw new ChatError("not_found", "no such conversation");
    return { botId: row.bot_id as BotId };
  }

  const toMessage = (r: MessageRow): Message => ({ id: r.id, role: r.role, content: r.content, createdAt: r.created_at });

  function messages(owner: OwnerId, id: ConversationId): Message[] {
    conversation(owner, id);
    const rows = db
      .prepare("SELECT id, role, content, created_at FROM messages WHERE owner_id = ? AND conversation_id = ? ORDER BY id")
      .all(owner, id) as MessageRow[];
    return rows.map(toMessage);
  }

  function append(owner: OwnerId, id: ConversationId, role: Role, content: string): Message {
    const row = db
      .prepare("INSERT INTO messages (owner_id, conversation_id, role, content) VALUES (?, ?, ?, ?) RETURNING id, role, content, created_at")
      .get(owner, id, role, content) as MessageRow;
    return toMessage(row);
  }

  return {
    messages,

    start(owner: OwnerId, botId: BotId): Conversation {
      if (!bots.get(owner, botId)) throw new ChatError("not_found", "no such bot");
      const id = randomUUID() as ConversationId;
      const row = db
        .prepare("INSERT INTO conversations (id, owner_id, bot_id) VALUES (?, ?, ?) RETURNING created_at")
        .get(id, owner, botId) as { created_at: string };
      return { id, botId, createdAt: row.created_at, title: null, preview: null, archived: false };
    },

    /** Newest first. `preview` is the start of the first message. Archived chats are left out unless asked for. */
    list(owner: OwnerId, botId: BotId, opts: { archived?: boolean } = {}): Conversation[] {
      const rows = db
        .prepare(
          `SELECT c.id, c.created_at, c.title, c.archived_at,
                  (SELECT content FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id LIMIT 1) AS preview
             FROM conversations c
            WHERE c.owner_id = ? AND c.bot_id = ? AND (c.archived_at IS NOT NULL) = ?
            ORDER BY c.created_at DESC, c.rowid DESC`,
        )
        .all(owner, botId, opts.archived ? 1 : 0) as {
        id: string;
        created_at: string;
        title: string | null;
        archived_at: string | null;
        preview: string | null;
      }[];
      return rows.map((r) => ({
        id: r.id as ConversationId,
        botId,
        createdAt: r.created_at,
        title: r.title,
        preview: r.preview?.slice(0, 80) ?? null,
        archived: r.archived_at !== null,
      }));
    },

    /** Change the name (`null` clears it) and/or the archived flag. Only the fields given change. */
    update(owner: OwnerId, id: ConversationId, patch: { title?: string | null; archived?: boolean }): void {
      conversation(owner, id);
      let title = patch.title;
      if (typeof title === "string") {
        title = title.trim();
        if (title === "") throw new ChatError("invalid", "a name cannot be empty");
        if (title.length > MAX_TITLE_CHARS) throw new ChatError("invalid", `a name is at most ${MAX_TITLE_CHARS} characters`);
      }
      if (title !== undefined) db.prepare("UPDATE conversations SET title = ? WHERE owner_id = ? AND id = ?").run(title, owner, id);
      if (patch.archived !== undefined) {
        db.prepare(
          "UPDATE conversations SET archived_at = CASE WHEN ? THEN coalesce(archived_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) END WHERE owner_id = ? AND id = ?",
        ).run(patch.archived ? 1 : 0, owner, id);
      }
    },

    /** Delete the conversation and, by cascade, its messages. A chat the bot is answering in cannot be deleted. */
    remove(owner: OwnerId, id: ConversationId): void {
      conversation(owner, id);
      if (busy.has(id)) throw new ChatError("busy", "the bot is still answering in this chat");
      db.prepare("DELETE FROM conversations WHERE owner_id = ? AND id = ?").run(owner, id);
    },

    /**
     * Store the user's message, run the bot, store its reply. `onText` gets the reply as it arrives. If the bot
     * fails the user's message stays and no reply is stored. One conversation answers one message at a time.
     */
    async send(
      owner: OwnerId,
      id: ConversationId,
      content: string,
      opts: { onText?: (chunk: string) => void; signal?: AbortSignal } = {},
    ): Promise<{ user: Message; assistant: Message }> {
      const text = content.trim();
      if (text === "") throw new ChatError("invalid", "write a message first");
      if (text.length > MAX_MESSAGE_CHARS) throw new ChatError("invalid", `a message is at most ${MAX_MESSAGE_CHARS} characters`);
      const { botId } = conversation(owner, id);
      const bot = bots.get(owner, botId);
      if (!bot) throw new ChatError("not_found", "no such bot");
      if (busy.has(id)) throw new ChatError("busy", "the bot is still answering the last message");

      busy.add(id);
      try {
        const history = messages(owner, id);
        const user = append(owner, id, "user", text);
        const reply = await providers.run(owner, bot.selection, {
          prompt: buildPrompt(bot.instructions, history, text, aboutMe.get(owner)),
          cwd: bot.workspacePath,
          signal: opts.signal,
          onText: opts.onText,
          tools: toolbox?.forBot(owner, bot, opts.signal),
        });
        if (reply.text.trim() === "") throw new ChatError("empty_reply", "the bot sent an empty reply");
        return { user, assistant: append(owner, id, "assistant", reply.text) };
      } finally {
        busy.delete(id);
      }
    },
  };
}

export type Chat = ReturnType<typeof createChat>;
