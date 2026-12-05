import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { asksForEveryTool, listRules, type RunSource } from "../approvals/approvals.ts";
import { askQuestion, cancelPendingDrafts } from "../approvals/questions.ts";
import type { Bot, BotId, Bots } from "../bots/bots.ts";
import { toolsInScope } from "../bots/tools.ts";
import type { OwnerId } from "../db/owner.ts";
import { inTransaction } from "../db/transaction.ts";
import { renderRecall, type Memories } from "../memory/memory.ts";
import type { Providers } from "../providers/providers.ts";
import { spentBefore } from "../providers/types.ts";
import type { Toolbox } from "../tools/toolbox.ts";
import {
  DEFAULT_LIMITS,
  RefusedFile,
  removeAttachments,
  saveStream,
  withAttachments,
  type Attachment,
  type AttachmentLimits,
} from "./attachments.ts";
import { recordUsage } from "../usage/usage.ts";
import { extractDraft, SETUP_OPTIONS, SETUP_PROMPT, SETUP_QUESTION, SETUP_TTL_MS, withoutDraft } from "./setup.ts";

export type ConversationId = string & { readonly __brand: "ConversationId" };
export type Role = "user" | "assistant";
/** `stopped` marks a reply the user cut off. `content` is what had arrived by then. */
export type Message = { id: number; role: Role; content: string; createdAt: string; stopped: boolean; attachments: Attachment[] };
export type Conversation = {
  id: ConversationId;
  botId: BotId;
  createdAt: string;
  /** The name the user gave it, or null. */
  title: string | null;
  preview: string | null;
  archived: boolean;
  /** False for a chat the owner turned memory off in: its bot is not offered the memory tool. */
  memory: boolean;
};

export type ChatErrorCode = "not_found" | "busy" | "invalid" | "too_large" | "empty_reply" | "stopped";
/** An expected failure. Callers can show the message. */
export class ChatError extends Error {
  code: ChatErrorCode;
  constructor(code: ChatErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export const MAX_MESSAGE_CHARS = 20_000;
const MAX_TITLE_CHARS = 200;
/** Older turns are dropped from the prompt past this, so a long chat keeps working. They stay stored. */
const MAX_HISTORY_CHARS = 60_000;

/**
 * The single prompt a driver receives: the bot's instructions, the memories recalled for this chat (if any), as much
 * recent conversation as fits, then the new message. Providers keep no session, so every reply is built from what is stored.
 * `setup` adds the interview's rules after the instructions, for a bot whose first chat is still the interview.
 */
export function buildPrompt(
  instructions: string,
  history: (Pick<Message, "role" | "content"> & { attachments?: Attachment[] })[],
  message: string,
  recalled = "",
  setup = false,
): string {
  const turns = history.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${withAttachments(m.content, m.attachments ?? [])}`);
  const kept: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    used += turns[i]!.length;
    if (used > MAX_HISTORY_CHARS) break;
    kept.unshift(turns[i]!);
  }
  return [
    instructions.trim(),
    setup ? SETUP_PROMPT : "",
    recalled,
    kept.length > 0 ? `Conversation so far:\n${kept.join("\n\n")}\n\nThe user's new message:` : "",
    message,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

type MessageRow = { id: number; role: Role; content: string; created_at: string; stopped: number };
type Reply = { user: Message; assistant: Message };
/** `source`: where the run came from, `chat` unless said. `jobId`: the queued job the turn runs, if a job started it. */
type RunOpts = { onText?: (chunk: string) => void; signal?: AbortSignal; source?: RunSource; jobId?: number };

/** What a turn needs once the stored conversation is in order: the earlier turns, the user's message, and the reply it replaces. */
type Prepared = { history: Message[]; user: Message; replaces?: number };

export function createChat(
  db: DatabaseSync,
  bots: Pick<Bots, "get">,
  providers: Pick<Providers, "run">,
  toolbox?: Pick<Toolbox, "forBot">,
  attachmentLimits: Partial<AttachmentLimits> = {},
  memories?: Pick<Memories, "recall">,
) {
  const limits: AttachmentLimits = { ...DEFAULT_LIMITS, ...attachmentLimits };
  /** The conversations a bot is answering now, each with the way to stop it. */
  const running = new Map<ConversationId, AbortController>();
  /** Files uploaded for a conversation's next message and not sent yet, by path. A restart forgets them; the files stay on disk. */
  const staged = new Map<ConversationId, Map<string, Attachment>>();
  /** Uploads in flight, so two at once cannot both take the last free place. */
  const uploading = new Map<ConversationId, number>();

  function conversation(owner: OwnerId, id: ConversationId): { botId: BotId; memory: boolean } {
    const row = db.prepare("SELECT bot_id, memory_off FROM conversations WHERE owner_id = ? AND id = ?").get(owner, id) as
      | { bot_id: string; memory_off: number }
      | undefined;
    if (!row) throw new ChatError("not_found", "no such conversation");
    return { botId: row.bot_id as BotId, memory: row.memory_off === 0 };
  }

  /**
   * The notes this bot saved that best match the chat's first message, as a prompt block. A turn later in the chat
   * searches with that same first message, so an edit or a delete shows in the chat's next turn. Reading the notes here
   * skips the memory tool's approval, so it is left out wherever a call to that tool would need an answer: a run whose message
   * someone else wrote, or a bot whose memory rule is not allow. "" as well when the chat has memory off, the bot has no
   * memory tool in its scope, or nothing matches.
   */
  function recalled(owner: OwnerId, bot: Pick<Bot, "id" | "tools" | "toolScope">, turn: { memory: boolean; source: RunSource }, history: Message[], user: Message): string {
    if (!memories || !turn.memory || !bot.tools.includes("memory") || !toolsInScope(bot.toolScope).includes("memory") || asksForEveryTool(turn.source)) return "";
    const rule = listRules(db, { ownerId: owner, botId: bot.id }).get("memory");
    if (rule === "approval" || rule === "block") return "";
    const first = history.find((m) => m.role === "user") ?? user;
    return renderRecall(memories.recall(owner, bot.id, first.content));
  }

  const toMessage = (r: MessageRow, attachments: Attachment[] = []): Message => ({
    id: r.id,
    role: r.role,
    content: r.content,
    createdAt: r.created_at,
    stopped: r.stopped === 1,
    attachments,
  });

  /** Every message as stored: what the bot is prompted with, so it still sees the drafts it wrote. */
  function stored(owner: OwnerId, id: ConversationId): Message[] {
    conversation(owner, id);
    const rows = db
      .prepare("SELECT id, role, content, created_at, stopped FROM messages WHERE owner_id = ? AND conversation_id = ? ORDER BY id")
      .all(owner, id) as MessageRow[];
    const files = db
      .prepare(
        `SELECT a.message_id, a.name, a.path, a.size FROM message_attachments a
           JOIN messages m ON m.id = a.message_id
          WHERE m.owner_id = ? AND m.conversation_id = ? ORDER BY a.id`,
      )
      .all(owner, id) as (Attachment & { message_id: number })[];
    return rows.map((r) =>
      toMessage(r, files.filter((f) => f.message_id === r.id).map(({ name, path, size }) => ({ name, path, size }))),
    );
  }

  /** What a page shows: a reply whose instructions block is held on a confirmation question loses the block, so the card is the one place the draft appears. */
  function messages(owner: OwnerId, id: ConversationId): Message[] {
    const all = stored(owner, id);
    const { botId } = conversation(owner, id);
    if (!all.some((m) => m.role === "assistant" && extractDraft(m.content) !== undefined)) return all;
    const held = new Set((db.prepare("SELECT draft FROM questions WHERE owner_id = ? AND bot_id = ? AND draft IS NOT NULL").all(owner, botId) as { draft: string }[]).map((r) => r.draft));
    return all.map((m) => {
      const draft = m.role === "assistant" ? extractDraft(m.content) : undefined;
      return draft !== undefined && held.has(draft) ? { ...m, content: withoutDraft(m.content) } : m;
    });
  }

  /** Not atomic on its own: a message with attachments is stored inside the caller's transaction. */
  function append(
    owner: OwnerId,
    id: ConversationId,
    role: Role,
    content: string,
    { stopped = false, attachments = [] }: { stopped?: boolean; attachments?: Attachment[] } = {},
  ): Message {
    const row = db
      .prepare(
        "INSERT INTO messages (owner_id, conversation_id, role, content, stopped) VALUES (?, ?, ?, ?, ?) RETURNING id, role, content, created_at, stopped",
      )
      .get(owner, id, role, content, stopped ? 1 : 0) as MessageRow;
    const insert = db.prepare("INSERT INTO message_attachments (owner_id, message_id, name, path, size) VALUES (?, ?, ?, ?, ?)");
    for (const a of attachments) insert.run(owner, row.id, a.name, a.path, a.size);
    return toMessage(row, attachments);
  }

  /** Delete the conversation's messages from `fromId` on. */
  function truncate(owner: OwnerId, id: ConversationId, fromId: number): void {
    db.prepare("DELETE FROM messages WHERE owner_id = ? AND conversation_id = ? AND id >= ?").run(owner, id, fromId);
  }

  /**
   * Run the bot for one turn and store its reply. A stop (or the browser leaving) keeps what the bot had said
   * so far, flagged `stopped`. A turn that replaces an old reply swaps it only once the new one is stored, so
   * a failed or empty regeneration leaves the old reply alone.
   */
  async function turn(owner: OwnerId, id: ConversationId, opts: RunOpts, prepare: () => Prepared): Promise<Reply> {
    const { botId, memory } = conversation(owner, id);
    const bot = bots.get(owner, botId);
    if (!bot) throw new ChatError("not_found", "no such bot");
    if (running.has(id)) throw new ChatError("busy", "the bot is still answering the last message");
    // A queued run's chat is its own until the run ends: a message sent first would answer in its place.
    const job = db
      .prepare("SELECT id FROM jobs WHERE owner_id = ? AND conversation_id = ? AND status IN ('queued', 'running', 'awaiting_approval')")
      .get(owner, id) as { id: number } | undefined;
    if (job && job.id !== opts.jobId) throw new ChatError("busy", "a queued run has not answered in this chat yet");

    // The interview runs only in a chat turn, and only while the bot has nothing written yet.
    const setup = (opts.source ?? "chat") === "chat" && bot.setupState === "pending" && bot.instructions.trim() === "";
    const stopper = new AbortController();
    running.set(id, stopper);
    try {
      const { history, user, replaces } = prepare();
      if (setup) cancelPendingDrafts(db, { ownerId: owner, botId }); // a draft the owner did not answer before talking on is out of date
      const signal = opts.signal ? AbortSignal.any([opts.signal, stopper.signal]) : stopper.signal;
      let partial = "";
      let text: string;
      try {
        const reply = await providers.run(owner, { ...bot.selection, effort: bot.effort }, {
          prompt: buildPrompt(bot.instructions, history, withAttachments(user.content, user.attachments), recalled(owner, bot, { memory, source: opts.source ?? "chat" }, history, user), setup),
          cwd: bot.workspacePath,
          signal,
          onText: (chunk) => {
            partial += chunk;
            opts.onText?.(chunk);
          },
          tools: toolbox?.forBot(owner, bot, signal, { memory, source: opts.source ?? "chat", conversationId: id }),
        }, { botId, jobId: opts.jobId, openRouterOnly: asksForEveryTool(opts.source ?? "chat") || bot.toolScope !== null, backup: bot.backup });
        recordUsage(db, { ownerId: owner, botId, conversationId: id, usage: reply.usage });
        text = reply.text;
      } catch (err) {
        const spent = spentBefore(err);
        if (spent) recordUsage(db, { ownerId: owner, botId, conversationId: id, usage: spent });
        if (!signal.aborted) throw err;
        text = partial;
      }
      const stopped = signal.aborted;
      if (text.trim() === "") {
        throw stopped
          ? new ChatError("stopped", "stopped before the bot said anything")
          : new ChatError("empty_reply", "the bot sent an empty reply");
      }
      const assistant = inTransaction(db, () => {
        if (replaces !== undefined) truncate(owner, id, replaces);
        const reply = append(owner, id, "assistant", text, { stopped });
        const draft = setup && !stopped ? extractDraft(text) : undefined;
        const now = draft === undefined ? undefined : bots.get(owner, botId); // the owner may have skipped, or typed instructions, while the reply was written
        if (draft !== undefined && now?.setupState === "pending" && now.instructions.trim() === "") {
          askQuestion(db, { ownerId: owner, botId, question: SETUP_QUESTION, options: Object.values(SETUP_OPTIONS), draft, ttlMs: SETUP_TTL_MS });
        }
        return reply;
      });
      return { user, assistant };
    } finally {
      running.delete(id);
    }
  }

  function validText(content: string): string {
    const text = content.trim();
    if (text === "") throw new ChatError("invalid", "write a message first");
    if (text.length > MAX_MESSAGE_CHARS) throw new ChatError("invalid", `a message is at most ${MAX_MESSAGE_CHARS} characters`);
    return text;
  }

  return {
    messages,
    limits,

    start(owner: OwnerId, botId: BotId): Conversation {
      if (!bots.get(owner, botId)) throw new ChatError("not_found", "no such bot");
      const id = randomUUID() as ConversationId;
      const row = db
        .prepare("INSERT INTO conversations (id, owner_id, bot_id) VALUES (?, ?, ?) RETURNING created_at")
        .get(id, owner, botId) as { created_at: string };
      return { id, botId, createdAt: row.created_at, title: null, preview: null, archived: false, memory: true };
    },

    /** Turn memory on or off for one conversation. Off means the bot is not given its memory tool in it. */
    setMemory(owner: OwnerId, id: ConversationId, enabled: boolean): { id: ConversationId; memory: boolean } {
      conversation(owner, id);
      db.prepare("UPDATE conversations SET memory_off = ? WHERE owner_id = ? AND id = ?").run(enabled ? 0 : 1, owner, id);
      return { id, memory: enabled };
    },

    /** Newest first. `preview` is the start of the first message. Archived chats are left out unless asked for. */
    list(owner: OwnerId, botId: BotId, opts: { archived?: boolean } = {}): Conversation[] {
      const rows = db
        .prepare(
          `SELECT c.id, c.created_at, c.title, c.archived_at, c.memory_off,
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
        memory_off: number;
        preview: string | null;
      }[];
      return rows.map((r) => ({
        id: r.id as ConversationId,
        botId,
        createdAt: r.created_at,
        title: r.title,
        preview: r.preview?.slice(0, 80) ?? null,
        archived: r.archived_at !== null,
        memory: r.memory_off === 0,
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
      const { botId } = conversation(owner, id);
      if (running.has(id)) throw new ChatError("busy", "the bot is still answering in this chat");
      db.prepare("DELETE FROM conversations WHERE owner_id = ? AND id = ?").run(owner, id);
      const left = staged.get(id);
      const bot = bots.get(owner, botId);
      if (left && bot) removeAttachments(bot.workspacePath, [...left.values()]);
      staged.delete(id);
    },

    /**
     * Save one uploaded file for this conversation's next message. The bytes are written as they arrive and
     * counted against the size limit; nothing is left behind if the upload fails or is cut off.
     */
    async stage(owner: OwnerId, id: ConversationId, name: string, body: AsyncIterable<Uint8Array>): Promise<Attachment> {
      const { botId } = conversation(owner, id);
      const bot = bots.get(owner, botId);
      if (!bot) throw new ChatError("not_found", "no such bot");
      const inFlight = uploading.get(id) ?? 0;
      if ((staged.get(id)?.size ?? 0) + inFlight >= limits.maxFiles) throw new ChatError("invalid", `attach at most ${limits.maxFiles} files to a message`);
      uploading.set(id, inFlight + 1);
      try {
        const saved = await saveStream(bot.workspacePath, name, body, limits.maxBytes);
        try {
          conversation(owner, id); // the chat can be deleted while its file is still arriving
        } catch (err) {
          removeAttachments(bot.workspacePath, [saved]);
          throw err;
        }
        staged.set(id, (staged.get(id) ?? new Map<string, Attachment>()).set(saved.path, saved));
        return saved;
      } catch (err) {
        if (err instanceof RefusedFile) throw new ChatError(err.reason === "too_large" ? "too_large" : "invalid", err.message);
        throw err;
      } finally {
        uploading.set(id, (uploading.get(id) ?? 1) - 1);
      }
    },

    /** What is waiting for this conversation's next message, so a page opened again can show it. */
    staged(owner: OwnerId, id: ConversationId): Attachment[] {
      conversation(owner, id);
      return [...(staged.get(id)?.values() ?? [])];
    },

    unstage(owner: OwnerId, id: ConversationId, path: string): boolean {
      const { botId } = conversation(owner, id);
      const file = staged.get(id)?.get(path);
      const bot = bots.get(owner, botId);
      if (!file || !bot) return false;
      removeAttachments(bot.workspacePath, [file]);
      staged.get(id)!.delete(path);
      return true;
    },

    /**
     * Store the user's message, run the bot, store its reply. `onText` gets the reply as it arrives. If the bot
     * fails the user's message stays and no reply is stored. One conversation answers one message at a time.
     * `attachments` are paths from `stage`; they are named in the prompt and are no longer waiting once the message is stored.
     */
    async send(
      owner: OwnerId,
      id: ConversationId,
      content: string,
      opts: RunOpts & { attachments?: string[] } = {},
    ): Promise<Reply> {
      const text = validText(content);
      conversation(owner, id);
      const files = [...new Set(opts.attachments ?? [])].map((path) => {
        const file = staged.get(id)?.get(path);
        if (!file) throw new ChatError("invalid", "an attached file is no longer there; attach it again");
        return file;
      });
      return turn(owner, id, opts, () => {
        const history = stored(owner, id);
        const user = inTransaction(db, () => append(owner, id, "user", text, { attachments: files }));
        for (const file of files) staged.get(id)?.delete(file.path);
        return { history, user };
      });
    },

    /**
     * Answer the last user message again from the same history. The new reply takes the old one's place, so
     * nothing is stored twice. When the last message has no reply yet (the bot failed), this just retries it.
     */
    async regenerate(owner: OwnerId, id: ConversationId, opts: RunOpts = {}): Promise<Reply> {
      return turn(owner, id, opts, () => {
        const all = stored(owner, id);
        const last = all.at(-1);
        if (!last) throw new ChatError("invalid", "there is nothing to answer yet");
        if (last.role === "user") return { history: all.slice(0, -1), user: last };
        const user = all.at(-2);
        if (user?.role !== "user") throw new ChatError("invalid", "there is no message to answer again");
        return { history: all.slice(0, -2), user, replaces: last.id };
      });
    },

    /**
     * Replace a sent user message with new text and answer it. The message and everything after it are
     * dropped first, so the conversation continues from that point.
     */
    async edit(owner: OwnerId, id: ConversationId, messageId: number, content: string, opts: RunOpts = {}): Promise<Reply> {
      const text = validText(content);
      return turn(owner, id, opts, () => {
        const all = stored(owner, id);
        const at = all.findIndex((m) => m.id === messageId);
        if (at < 0) throw new ChatError("not_found", "no such message");
        if (all[at]!.role !== "user") throw new ChatError("invalid", "only your own messages can be edited");
        const user = inTransaction(db, () => {
          truncate(owner, id, messageId);
          return append(owner, id, "user", text);
        });
        return { history: all.slice(0, at), user };
      });
    },

    /** Stop the bot's answer in this conversation. The part it had said is kept. False when nothing was running. */
    stop(owner: OwnerId, id: ConversationId): boolean {
      conversation(owner, id);
      const stopper = running.get(id);
      stopper?.abort();
      return stopper !== undefined;
    },
  };
}

export type Chat = ReturnType<typeof createChat>;
