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
/** How many messages one chat answers at once. Each reply costs what it would cost sent alone: the prompt is the same size. */
export const MAX_PARALLEL_REPLIES = 10;
/** How much of another message still being answered a prompt names, so the bot leaves that job to its own reply. */
const IN_PROGRESS_CHARS = 200;

/**
 * The single prompt a driver receives: the bot's instructions, the memories recalled for this chat (if any), as much
 * recent conversation as fits, then the new message. Providers keep no session, so every reply is built from what is stored.
 * `setup` adds the interview's rules after the instructions, for a bot whose first chat is still the interview.
 * `inProgress` is the user's other messages in this chat that are being answered right now, each named in one short line.
 */
export function buildPrompt(
  instructions: string,
  history: (Pick<Message, "role" | "content"> & { attachments?: Attachment[] })[],
  message: string,
  recalled = "",
  setup = false,
  inProgress: string[] = [],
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
    kept.length > 0 ? `Conversation so far:\n${kept.join("\n\n")}` : "",
    inProgress.length > 0
      ? `The user's other messages below are being answered in separate replies right now. Leave them to those replies:\n${inProgress.map((m) => `- ${oneLine(m, IN_PROGRESS_CHARS)}`).join("\n")}`
      : "",
    kept.length > 0 || inProgress.length > 0 ? "The user's new message:" : "",
    message,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

type MessageRow = { id: number; role: Role; content: string; created_at: string; stopped: number };
type Reply = { user: Message; assistant: Message };
/**
 * `source`: where the run came from, `chat` unless said. `jobId`: the queued job the turn runs, if a job started it.
 * `onStart`: called once the user's message is stored and the reply has started or is waiting its turn, before the bot answers.
 */
type RunOpts = { onText?: (chunk: string) => void; onStart?: (user: Message) => void; signal?: AbortSignal; source?: RunSource; jobId?: number };

/**
 * What a turn needs once the stored conversation is in order: the earlier turns, the user's message, the reply it replaces,
 * and the user's other messages that are still being answered.
 */
type Prepared = { history: Message[]; user: Message; replaces?: number; inProgress?: string[] };

/**
 * A reply being written now. `turn` is the id of the user message it answers, and names the reply until it is stored.
 * `waiting`: why the reply has not started yet, while its message waits behind a queued run.
 */
export type LiveReply = { conversationId: ConversationId; botId: BotId; turn: number; replaces?: number; question: string; text: string; startedAt: string; waiting?: string };
export type ReplyOutcome = "done" | "stopped" | "failed";
/** What a page is told about the replies being written, so it can show them wherever it is. */
export type ReplyEvent =
  | { type: "started"; reply: LiveReply }
  | { type: "text"; conversationId: ConversationId; turn: number; text: string }
  | { type: "ended"; conversationId: ConversationId; botId: BotId; turn: number; outcome: ReplyOutcome; error?: string };
/** `alone`: no other reply may run in the chat beside this one. */
type Running = LiveReply & { owner: OwnerId; stopper: AbortController; alone: boolean };
/** A message that waits for a queued run to answer in its chat first. `start` runs its turn; `cancel` ends it before it starts. */
type Waiting = LiveReply & { owner: OwnerId; start: () => void; cancel: () => void };
const QUESTION_CHARS = 120;
const TOO_MANY_REPLIES = `${MAX_PARALLEL_REPLIES} replies are already being written in this chat. Wait for one to finish, or stop one.`;
export const WAITING_FOR_JOB = "the bot is answering a queued run in this chat first";
/** How often messages waiting behind a queued run look again, for a run that ends without a reply (cancelled from the bell). */
const RELEASE_POLL_MS = 1_000;

export function createChat(
  db: DatabaseSync,
  bots: Pick<Bots, "get">,
  providers: Pick<Providers, "run">,
  toolbox?: Pick<Toolbox, "forBot" | "approverFor">,
  attachmentLimits: Partial<AttachmentLimits> = {},
  memories?: Pick<Memories, "recall">,
) {
  const limits: AttachmentLimits = { ...DEFAULT_LIMITS, ...attachmentLimits };
  /** The replies being written now, by conversation and then by the user message each answers. */
  const running = new Map<ConversationId, Map<number, Running>>();
  const listeners = new Set<{ owner: OwnerId; listener: (event: ReplyEvent) => void }>();
  function emit(owner: OwnerId, event: ReplyEvent): void {
    for (const l of listeners) if (l.owner === owner) l.listener(event);
  }
  const live = (r: LiveReply): LiveReply => ({
    conversationId: r.conversationId,
    botId: r.botId,
    turn: r.turn,
    replaces: r.replaces,
    question: r.question,
    text: r.text,
    startedAt: r.startedAt,
    ...(r.waiting === undefined ? {} : { waiting: r.waiting }),
  });
  /** Messages waiting behind a queued run, by conversation and then by message id, oldest first. */
  const waiting = new Map<ConversationId, Map<number, Waiting>>();
  let releaseTimer: ReturnType<typeof setInterval> | undefined;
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
      .prepare("SELECT id, role, content, created_at, stopped FROM messages WHERE owner_id = ? AND conversation_id = ? ORDER BY coalesce(reply_to, id), id")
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

  /** Not atomic on its own: a message with attachments is stored inside the caller's transaction. `replyTo`: the message a reply answers. */
  function append(
    owner: OwnerId,
    id: ConversationId,
    role: Role,
    content: string,
    { stopped = false, attachments = [], replyTo = null }: { stopped?: boolean; attachments?: Attachment[]; replyTo?: number | null } = {},
  ): Message {
    const row = db
      .prepare(
        "INSERT INTO messages (owner_id, conversation_id, role, content, stopped, reply_to) VALUES (?, ?, ?, ?, ?, ?) RETURNING id, role, content, created_at, stopped",
      )
      .get(owner, id, role, content, stopped ? 1 : 0, replyTo) as MessageRow;
    const insert = db.prepare("INSERT INTO message_attachments (owner_id, message_id, name, path, size) VALUES (?, ?, ?, ?, ?)");
    for (const a of attachments) insert.run(owner, row.id, a.name, a.path, a.size);
    return toMessage(row, attachments);
  }

  /** Delete the user message `fromId` and everything after it in reading order. A reply to an earlier message stays, wherever it was stored. */
  function truncate(owner: OwnerId, id: ConversationId, fromId: number): void {
    db.prepare("DELETE FROM messages WHERE owner_id = ? AND conversation_id = ? AND coalesce(reply_to, id) >= ?").run(owner, id, fromId);
  }

  /**
   * Run the bot for one turn and store its reply. A stop keeps what the bot had said so far, flagged `stopped`. A turn that
   * replaces an old reply swaps it only once the new one is stored, so a failed or empty regeneration leaves the old reply alone.
   * Up to MAX_PARALLEL_REPLIES messages typed in a chat are answered at once. `alone` turns (regenerate, edit), the setup
   * interview and runs a job started have the chat to themselves. Whether a queued run is ahead is the caller's check.
   */
  async function turn(owner: OwnerId, id: ConversationId, opts: RunOpts, prepare: () => Prepared, alone = false): Promise<Reply> {
    const { botId, memory } = conversation(owner, id);
    const bot = bots.get(owner, botId);
    if (!bot) throw new ChatError("not_found", "no such bot");
    const source = opts.source ?? "chat";
    // The interview runs only in a chat turn, and only while the bot has nothing written yet.
    const setup = source === "chat" && bot.setupState === "pending" && bot.instructions.trim() === "";
    const solo = alone || setup || source !== "chat";
    const here = running.get(id) ?? new Map<number, Running>();
    const refused = refusal(here, solo);
    if (refused) throw new ChatError("busy", refused);

    // Everything above and the two lines below run without a pause, so no other turn can start between the checks and this one taking its place.
    const { history, user, replaces, inProgress } = prepare();
    const run: Running = {
      owner,
      conversationId: id,
      botId,
      turn: user.id,
      replaces,
      question: oneLine(user.content, QUESTION_CHARS),
      text: "",
      startedAt: new Date().toISOString(),
      stopper: new AbortController(),
      alone: solo,
    };
    running.set(id, here.set(user.id, run));
    emit(owner, { type: "started", reply: live(run) });
    let outcome: ReplyOutcome = "failed";
    let error: string | undefined;
    try {
      opts.onStart?.(user);
      if (setup) cancelPendingDrafts(db, { ownerId: owner, botId }); // a draft the owner did not answer before talking on is out of date
      const signal = opts.signal ? AbortSignal.any([opts.signal, run.stopper.signal]) : run.stopper.signal;
      let text: string;
      try {
        const reply = await providers.run(owner, { ...bot.selection, effort: bot.effort }, {
          prompt: buildPrompt(bot.instructions, history, withAttachments(user.content, user.attachments), recalled(owner, bot, { memory, source }, history, user), setup, inProgress),
          cwd: bot.workspacePath,
          signal,
          onText: (chunk) => {
            run.text += chunk;
            emit(owner, { type: "text", conversationId: id, turn: user.id, text: chunk });
            opts.onText?.(chunk);
          },
          tools: toolbox?.forBot(owner, bot, signal, { memory, source, conversationId: id }),
          approve: toolbox?.approverFor(owner, bot, source),
        }, { botId, jobId: opts.jobId, openRouterOnly: asksForEveryTool(source) || bot.toolScope !== null, backup: bot.backup });
        recordUsage(db, { ownerId: owner, botId, conversationId: id, usage: reply.usage });
        text = reply.text;
      } catch (err) {
        const spent = spentBefore(err);
        if (spent) recordUsage(db, { ownerId: owner, botId, conversationId: id, usage: spent });
        if (!signal.aborted) throw err;
        text = run.text;
      }
      const stopped = signal.aborted;
      if (text.trim() === "") {
        throw stopped
          ? new ChatError("stopped", "stopped before the bot said anything")
          : new ChatError("empty_reply", "the bot sent an empty reply");
      }
      const assistant = inTransaction(db, () => {
        if (replaces !== undefined) db.prepare("DELETE FROM messages WHERE owner_id = ? AND conversation_id = ? AND id = ?").run(owner, id, replaces);
        const reply = append(owner, id, "assistant", text, { stopped, replyTo: user.id });
        const draft = setup && !stopped ? extractDraft(text) : undefined;
        const now = draft === undefined ? undefined : bots.get(owner, botId); // the owner may have skipped, or typed instructions, while the reply was written
        if (draft !== undefined && now?.setupState === "pending" && now.instructions.trim() === "") {
          askQuestion(db, { ownerId: owner, botId, question: SETUP_QUESTION, options: Object.values(SETUP_OPTIONS), draft, ttlMs: SETUP_TTL_MS });
        }
        return reply;
      });
      outcome = stopped ? "stopped" : "done";
      return { user, assistant };
    } catch (err) {
      if (err instanceof ChatError && err.code === "stopped") outcome = "stopped";
      else error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      here.delete(user.id);
      if (here.size === 0 && running.get(id) === here) running.delete(id);
      emit(owner, { type: "ended", conversationId: id, botId, turn: user.id, outcome, error });
      release(id, opts.jobId);
    }
  }

  /** Why no new reply may start beside the ones running in a chat, or undefined when one may. */
  function refusal(here: Map<number, Running>, solo: boolean): string | undefined {
    if (here.size > 0 && (solo || [...here.values()].some((r) => r.alone))) return "the bot is still answering in this chat";
    if (here.size >= MAX_PARALLEL_REPLIES) return TOO_MANY_REPLIES;
    return undefined;
  }

  /** A queued, running or held run linked to this chat, other than `done`: a run whose turn has just ended. */
  function jobAhead(owner: OwnerId, id: ConversationId, done?: number): boolean {
    return (
      db
        .prepare("SELECT 1 FROM jobs WHERE owner_id = ? AND conversation_id = ? AND status IN ('queued', 'running', 'awaiting_approval') AND id IS NOT ?")
        .get(owner, id, done ?? null) !== undefined
    );
  }

  /** A queued run's chat is its own until the run ends: a regenerate or edit first would answer in its place. */
  function refuseIfJobAhead(owner: OwnerId, id: ConversationId, opts: RunOpts): void {
    if (opts.jobId === undefined && jobAhead(owner, id)) throw new ChatError("busy", "a queued run has not answered in this chat yet");
  }

  /**
   * The prompt for `user`: the stored chat without the messages still being answered or still waiting, which are named
   * instead. A message that waited is prompted with the chat as it is when it starts, so it sees the run that went first.
   */
  function context(owner: OwnerId, id: ConversationId, user: Message): Prepared {
    const busy = new Set([...(running.get(id)?.keys() ?? []), ...(waiting.get(id)?.keys() ?? [])]);
    const all = stored(owner, id).filter((m) => m.id !== user.id);
    return { history: all.filter((m) => !busy.has(m.id)), user, inProgress: all.filter((m) => busy.has(m.id)).map((m) => m.content) };
  }

  /**
   * Hold a stored message until the queued run ahead of it in its chat has answered. The page is told at once, with why
   * it waits, and again when its reply starts. Resolves as `turn` does once the message is answered.
   */
  function waitBehindJob(owner: OwnerId, id: ConversationId, botId: BotId, user: Message, opts: RunOpts): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      const base = { owner, conversationId: id, botId, turn: user.id, question: oneLine(user.content, QUESTION_CHARS), text: "", startedAt: new Date().toISOString(), waiting: WAITING_FOR_JOB };
      const ended = (outcome: ReplyOutcome, error?: string): void => emit(owner, { type: "ended", conversationId: id, botId, turn: user.id, outcome, error });
      let begun = false;
      const entry: Waiting = {
        ...base,
        start: () => {
          turn(owner, id, { ...opts, onStart: () => (begun = true) }, () => context(owner, id, user)).then(resolve, (err: unknown) => {
            if (!begun) ended("failed", err instanceof Error ? err.message : String(err));
            reject(err);
          });
        },
        cancel: () => {
          ended("stopped");
          reject(new ChatError("stopped", "stopped before the bot said anything"));
        },
      };
      waiting.set(id, (waiting.get(id) ?? new Map<number, Waiting>()).set(user.id, entry));
      emit(owner, { type: "started", reply: live(entry) });
      opts.onStart?.(user);
      releaseTimer ??= setInterval(() => {
        for (const waitingIn of waiting.keys()) release(waitingIn);
        if (waiting.size === 0) {
          clearInterval(releaseTimer);
          releaseTimer = undefined;
        }
      }, RELEASE_POLL_MS); // not unref'd: a waiting message is work in progress, and the timer stops once none waits
    });
  }

  /** Start the messages waiting in this chat, oldest first, while no run is ahead of them and a reply may start. */
  function release(id: ConversationId, done?: number): void {
    const held = waiting.get(id);
    for (const entry of held?.values() ?? []) {
      if (jobAhead(entry.owner, id, done) || refusal(running.get(id) ?? new Map<number, Running>(), false)) break;
      held!.delete(entry.turn);
      entry.start();
    }
    if (held?.size === 0) waiting.delete(id);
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
      if (running.get(id)?.size || waiting.get(id)?.size) throw new ChatError("busy", "the bot is still answering in this chat");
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
     * fails the user's message stays and no reply is stored. A chat answers up to MAX_PARALLEL_REPLIES messages at once:
     * each reply is prompted with the chat as it was when its message was sent, and the messages still being answered are
     * named in one line each, not given as turns. `attachments` are paths from `stage`; they are named in the prompt and are
     * no longer waiting once the message is stored. A message sent while a queued run has the chat is stored and waits
     * behind the run, as do the messages after it, until the run has answered.
     */
    async send(
      owner: OwnerId,
      id: ConversationId,
      content: string,
      opts: RunOpts & { attachments?: string[] } = {},
    ): Promise<Reply> {
      const text = validText(content);
      const { botId } = conversation(owner, id);
      const files = [...new Set(opts.attachments ?? [])].map((path) => {
        const file = staged.get(id)?.get(path);
        if (!file) throw new ChatError("invalid", "an attached file is no longer there; attach it again");
        return file;
      });
      const store = (): Message => {
        const user = inTransaction(db, () => append(owner, id, "user", text, { attachments: files }));
        for (const file of files) staged.get(id)?.delete(file.path);
        return user;
      };
      const held = waiting.get(id)?.size ?? 0;
      if (opts.jobId === undefined && (held > 0 || jobAhead(owner, id))) {
        if ((running.get(id)?.size ?? 0) + held >= MAX_PARALLEL_REPLIES) throw new ChatError("busy", TOO_MANY_REPLIES);
        return waitBehindJob(owner, id, botId, store(), opts);
      }
      return turn(owner, id, opts, () => context(owner, id, store()));
    },

    /**
     * Answer the last user message again from the same history. The new reply takes the old one's place, so
     * nothing is stored twice. When the last message has no reply yet (the bot failed), this just retries it.
     */
    async regenerate(owner: OwnerId, id: ConversationId, opts: RunOpts = {}): Promise<Reply> {
      refuseIfJobAhead(owner, id, opts);
      return turn(owner, id, opts, () => {
        const held = waiting.get(id);
        const all = stored(owner, id).filter((m) => !held?.has(m.id)); // a message waiting behind the run is answered on its own
        const last = all.at(-1);
        if (!last) throw new ChatError("invalid", "there is nothing to answer yet");
        if (last.role === "user") return { history: all.slice(0, -1), user: last };
        const user = all.at(-2);
        if (user?.role !== "user") throw new ChatError("invalid", "there is no message to answer again");
        return { history: all.slice(0, -2), user, replaces: last.id };
      }, true);
    },

    /**
     * Replace a sent user message with new text and answer it. The message and everything after it are
     * dropped first, so the conversation continues from that point.
     */
    async edit(owner: OwnerId, id: ConversationId, messageId: number, content: string, opts: RunOpts = {}): Promise<Reply> {
      const text = validText(content);
      refuseIfJobAhead(owner, id, opts);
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
      }, true);
    },

    /**
     * Stop the reply to the user message `turn` in this conversation, or every reply in it when `turn` is left out. The part
     * already written is kept; a message still waiting keeps no reply. False when nothing matching was running or waiting.
     */
    stop(owner: OwnerId, id: ConversationId, turn?: number): boolean {
      conversation(owner, id);
      const stopping = [...(running.get(id)?.values() ?? [])].filter((r) => turn === undefined || r.turn === turn);
      for (const r of stopping) r.stopper.abort();
      const held = waiting.get(id);
      const dropping = [...(held?.values() ?? [])].filter((w) => turn === undefined || w.turn === turn);
      for (const w of dropping) {
        held!.delete(w.turn);
        w.cancel();
      }
      if (held?.size === 0) waiting.delete(id);
      return stopping.length + dropping.length > 0;
    },

    /** Every reply being written now for this owner, across all bots, with the text so far, and every message waiting its turn. */
    replies(owner: OwnerId): LiveReply[] {
      return [...running.values(), ...waiting.values()].flatMap((here) => [...here.values()]).filter((r) => r.owner === owner).map(live);
    },

    /** Hear about each reply as it starts, writes and ends. Returns the way to stop listening. */
    subscribe(owner: OwnerId, listener: (event: ReplyEvent) => void): () => void {
      const entry = { owner, listener };
      listeners.add(entry);
      return () => void listeners.delete(entry);
    },
  };
}

export type Chat = ReturnType<typeof createChat>;
