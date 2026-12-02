import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { buildPrompt, createChat, ChatError, type ConversationId } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import type { Providers } from "../src/providers/providers.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const BOB = "bob" as OwnerId;

let tmp: string;
let dbPath: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-chat-"));
  dbPath = join(tmp, "app.db");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

type Call = Parameters<Providers["run"]>;
type Req = Call[2];

/** A provider that records every call and replies with whatever `script` says (a list of streamed pieces). */
function setup() {
  const db = openDb(dbPath);
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const codex = vault.add(LOCAL_OWNER, { name: "codex", kind: "codex_cli" });
  const bot = bots.create(LOCAL_OWNER, {
    name: "Helper",
    instructions: "You are a helpful bot.",
    selection: { providerId: claude.id, model: "sonnet" },
    tools: [],
  });

  const calls: Call[] = [];
  let script: string[] | (() => Promise<string[]>) = ["ok"];
  const providers: Pick<Providers, "run"> = {
    async run(...call) {
      calls.push(call);
      const pieces = typeof script === "function" ? await script() : script;
      for (const p of pieces) call[2].onText?.(p);
      return { text: pieces.join("") };
    },
  };
  const chat = createChat(db, bots, providers);
  return { db, vault, bots, chat, bot, claude, codex, calls, reply: (s: typeof script) => (script = s) };
}

const code = (c: string) => (e: unknown) => e instanceof ChatError && e.code === c;

test("a message is stored with the bot's reply, and the bot is run with its own selection, workspace and prompt", async () => {
  const { chat, bot, calls, reply } = setup();
  reply(["Hello", " there"]);
  const conv = chat.start(LOCAL_OWNER, bot.id);

  const pieces: string[] = [];
  const { user, assistant } = await chat.send(LOCAL_OWNER, conv.id, "  hi bot  ", { onText: (p) => pieces.push(p) });

  assert.deepEqual([user.role, user.content, assistant.role, assistant.content], ["user", "hi bot", "assistant", "Hello there"]);
  assert.deepEqual(pieces, ["Hello", " there"]);
  assert.ok(user.id < assistant.id);
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id), [user, assistant]);

  const [owner, selection, req] = calls[0]!;
  assert.equal(owner, LOCAL_OWNER);
  assert.deepEqual(selection, bot.selection);
  assert.equal(req.cwd, bot.workspacePath);
  assert.equal(req.prompt, "You are a helpful bot.\n\nhi bot");
});

test("the owner's about-me text reaches the bot ahead of its instructions without being typed in the chat, and only for that owner", async () => {
  const { db, chat, bot, calls } = setup();
  const aboutMe = createAboutMe(db);
  const conv = chat.start(LOCAL_OWNER, bot.id);

  await chat.send(LOCAL_OWNER, conv.id, "hello");
  assert.equal(calls[0]![2].prompt, "You are a helpful bot.\n\nhello");

  aboutMe.set(LOCAL_OWNER, "  I am a nurse in Leeds.  ");
  aboutMe.set(BOB, "Bob's secret");
  await chat.send(LOCAL_OWNER, conv.id, "hello again");
  const prompt = calls[1]![2].prompt;
  assert.ok(prompt.startsWith("About the person you are talking to:\nI am a nurse in Leeds.\n\nYou are a helpful bot.\n\n"), prompt);
  assert.ok(!prompt.includes("Bob's secret"));

  aboutMe.set(LOCAL_OWNER, "");
  await chat.send(LOCAL_OWNER, conv.id, "and now");
  assert.ok(!calls[2]![2].prompt.includes("nurse"));
});

test("buildPrompt puts about-me first, then instructions, then the conversation", () => {
  assert.equal(
    buildPrompt("Be brief.", [{ role: "user", content: "a" }], "b", "I like tea."),
    "About the person you are talking to:\nI like tea.\n\nBe brief.\n\nConversation so far:\nUser: a\n\nThe user's new message:\n\nb",
  );
});

test("each reply sees the earlier conversation, and it all survives a restart", async () => {
  const first = setup();
  const conv = first.chat.start(LOCAL_OWNER, first.bot.id);
  first.reply(["Paris"]);
  await first.chat.send(LOCAL_OWNER, conv.id, "capital of France?");
  first.db.close();

  const again = setup2();
  again.reply(["about 2 million"]);
  await again.chat.send(LOCAL_OWNER, conv.id, "and its population?");
  assert.equal(
    again.calls[0]![2].prompt,
    "You are a helpful bot.\n\nConversation so far:\nUser: capital of France?\n\nAssistant: Paris\n\nThe user's new message:\n\nand its population?",
  );
  assert.deepEqual(again.chat.messages(LOCAL_OWNER, conv.id).map((m) => m.content), [
    "capital of France?",
    "Paris",
    "and its population?",
    "about 2 million",
  ]);

  /** Reopen the same database file without re-adding providers and bots. */
  function setup2() {
    const db = openDb(dbPath);
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
    const calls: Call[] = [];
    let pieces = ["ok"];
    const chat = createChat(db, bots, {
      async run(...call) {
        calls.push(call);
        return { text: pieces.join("") };
      },
    });
    return { chat, calls, reply: (p: string[]) => (pieces = p) };
  }
});

test("switching the bot's provider and model mid-conversation keeps the history and uses the new selection", async () => {
  const { chat, bots, bot, codex, calls, reply } = setup();
  const conv = chat.start(LOCAL_OWNER, bot.id);
  reply(["from claude"]);
  await chat.send(LOCAL_OWNER, conv.id, "first question");

  bots.update(LOCAL_OWNER, bot.id, { selection: { providerId: codex.id, model: "gpt-6.2-sol" } });
  reply(["from codex"]);
  await chat.send(LOCAL_OWNER, conv.id, "second question");

  assert.deepEqual(calls.map((c) => c[1]), [bot.selection, { providerId: codex.id, model: "gpt-6.2-sol" }]);
  assert.match(calls[1]![2].prompt, /User: first question\n\nAssistant: from claude/);
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id).map((m) => m.content), ["first question", "from claude", "second question", "from codex"]);
});

test("a failed run keeps the user's message, stores no reply, and the conversation can continue", async () => {
  const { chat, bot, reply } = setup();
  const conv = chat.start(LOCAL_OWNER, bot.id);
  reply(async () => {
    throw new Error("provider down");
  });
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "hello?"), /provider down/);
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id).map((m) => [m.role, m.content]), [["user", "hello?"]]);

  reply(["back"]);
  await chat.send(LOCAL_OWNER, conv.id, "try again");
  assert.equal(chat.messages(LOCAL_OWNER, conv.id).length, 3);

  reply(["   "]);
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "empty?"), code("empty_reply"));
  assert.equal(chat.messages(LOCAL_OWNER, conv.id).length, 4, "the blank reply was not stored");
});

test("a conversation answers one message at a time, but different conversations run together", async () => {
  const { chat, bot, reply } = setup();
  const a = chat.start(LOCAL_OWNER, bot.id);
  const b = chat.start(LOCAL_OWNER, bot.id);
  let finish!: () => void;
  const gate = new Promise<void>((r) => (finish = r));
  reply(async () => {
    await gate;
    return ["done"];
  });

  const first = chat.send(LOCAL_OWNER, a.id, "one");
  await assert.rejects(chat.send(LOCAL_OWNER, a.id, "two"), code("busy"));
  const other = chat.send(LOCAL_OWNER, b.id, "elsewhere");
  finish();
  await Promise.all([first, other]);

  assert.equal(chat.messages(LOCAL_OWNER, a.id).length, 2, "the rejected message was not stored");
  await chat.send(LOCAL_OWNER, a.id, "now it is free");
});

test("one owner cannot see, start, or send into another owner's bot or conversation", async () => {
  const { chat, bot, db, calls } = setup();
  const mine = chat.start(LOCAL_OWNER, bot.id);
  await chat.send(LOCAL_OWNER, mine.id, "private");
  calls.length = 0;

  assert.throws(() => chat.start(BOB, bot.id), code("not_found"));
  assert.throws(() => chat.messages(BOB, mine.id), code("not_found"));
  assert.deepEqual(chat.list(BOB, bot.id), []);
  await assert.rejects(chat.send(BOB, mine.id, "let me in"), code("not_found"));
  assert.equal(calls.length, 0, "no provider was run for the rejected calls");

  assert.throws(() => db.prepare("INSERT INTO conversations (id, owner_id, bot_id) VALUES ('x', ?, ?)").run(BOB, bot.id), /FOREIGN KEY/);
  assert.throws(() => db.prepare("INSERT INTO messages (owner_id, conversation_id, role, content) VALUES (?, ?, 'user', 'x')").run(BOB, mine.id), /FOREIGN KEY/);
});

test("empty and oversized messages are rejected before anything is stored or run", async () => {
  const { chat, bot, calls } = setup();
  const conv = chat.start(LOCAL_OWNER, bot.id);
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "   "), code("invalid"));
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "x".repeat(20_001)), code("invalid"));
  await assert.rejects(chat.send(LOCAL_OWNER, "missing" as ConversationId, "hi"), code("not_found"));
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id), []);
  assert.equal(calls.length, 0);
});

test("conversations list newest first with a preview, and deleting the bot deletes them and their messages", async () => {
  const { chat, bots, bot, db } = setup();
  const older = chat.start(LOCAL_OWNER, bot.id);
  const newer = chat.start(LOCAL_OWNER, bot.id);
  await chat.send(LOCAL_OWNER, older.id, "y".repeat(200));

  const list = chat.list(LOCAL_OWNER, bot.id);
  assert.deepEqual(list.map((c) => c.id), [newer.id, older.id]);
  assert.deepEqual([list[0]!.preview, list[1]!.preview], [null, "y".repeat(80)]);

  assert.ok(bots.remove(LOCAL_OWNER, bot.id));
  assert.equal(db.prepare("SELECT count(*) AS n FROM conversations").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get()?.n, 0);
});

test("a listed chat says when it was last written to and how the bot's newest reply starts", async () => {
  const { chat, bot, reply } = setup();
  const quiet = chat.start(LOCAL_OWNER, bot.id);
  const busy = chat.start(LOCAL_OWNER, bot.id);
  reply(["first answer"]);
  await chat.send(LOCAL_OWNER, busy.id, "hello");
  reply(["**second** answer ", "z".repeat(300)]);
  await chat.send(LOCAL_OWNER, busy.id, "again");

  const listed = new Map(chat.list(LOCAL_OWNER, bot.id).map((c) => [c.id, c]));
  assert.deepEqual([listed.get(quiet.id)!.lastAt, listed.get(quiet.id)!.reply], [quiet.createdAt, null]);
  const newest = chat.messages(LOCAL_OWNER, busy.id).at(-1)!;
  assert.equal(listed.get(busy.id)!.lastAt, newest.createdAt);
  assert.equal(listed.get(busy.id)!.reply, ("**second** answer " + "z".repeat(300)).slice(0, 200));
});

/** A provider that says `said`, then waits until it is aborted, as a bot does when the user presses Stop. */
function stoppable(said: string[]) {
  return async (req: Req) => {
    for (const p of said) req.onText?.(p);
    await new Promise((_, reject) => req.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    return { text: "" };
  };
}

test("stop keeps what the bot had said, marks it stopped, and the conversation carries on", async () => {
  const { db, bots, bot } = setup();
  let run: (req: Req) => Promise<{ text: string }> = stoppable(["Once ", "upon"]);
  const chat = createChat(db, bots, { run: (_o, _s, req) => run(req) });
  const conv = chat.start(LOCAL_OWNER, bot.id);
  assert.equal(chat.stop(LOCAL_OWNER, conv.id), false, "nothing is running yet");

  const pending = chat.send(LOCAL_OWNER, conv.id, "tell a story");
  assert.equal(chat.stop(LOCAL_OWNER, conv.id), true);
  const { user, assistant } = await pending;
  assert.deepEqual([assistant.content, assistant.stopped, user.stopped], ["Once upon", true, false]);
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id), [user, assistant]);
  assert.equal(chat.stop(LOCAL_OWNER, conv.id), false, "the conversation is free again");

  run = async () => ({ text: "A new story." });
  const next = await chat.send(LOCAL_OWNER, conv.id, "another");
  assert.equal(next.assistant.stopped, false);
  assert.equal(chat.messages(LOCAL_OWNER, conv.id).length, 4);
  assert.throws(() => chat.stop(BOB, conv.id), code("not_found"));
});

test("stopping before the bot says anything stores no reply and leaves the message; a dropped connection keeps the partial", async () => {
  const { db, bots, bot } = setup();
  let run = stoppable([]);
  const chat = createChat(db, bots, { run: (_o, _s, req) => run(req) });
  const conv = chat.start(LOCAL_OWNER, bot.id);

  const early = chat.send(LOCAL_OWNER, conv.id, "hello");
  chat.stop(LOCAL_OWNER, conv.id);
  await assert.rejects(early, code("stopped"));
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id).map((m) => [m.role, m.content]), [["user", "hello"]]);

  run = stoppable(["partial"]);
  const browser = new AbortController();
  const dropped = chat.send(LOCAL_OWNER, conv.id, "again", { signal: browser.signal });
  browser.abort();
  assert.equal((await dropped).assistant.content, "partial");
  assert.equal(chat.messages(LOCAL_OWNER, conv.id).at(-1)!.stopped, true);
});

test("regenerate answers the last message again from the same history and replaces the stored reply", async () => {
  const { chat, bot, calls, reply } = setup();
  const conv = chat.start(LOCAL_OWNER, bot.id);
  reply(["Paris"]);
  await chat.send(LOCAL_OWNER, conv.id, "capital of France?");
  reply(["about 2 million"]);
  const second = await chat.send(LOCAL_OWNER, conv.id, "population?");

  reply(["roughly 2.1 million"]);
  const pieces: string[] = [];
  const again = await chat.regenerate(LOCAL_OWNER, conv.id, { onText: (p) => pieces.push(p) });

  assert.deepEqual(pieces, ["roughly 2.1 million"]);
  assert.equal(again.user.id, second.user.id, "the same user message is answered");
  assert.equal(calls[2]![2].prompt, calls[1]![2].prompt, "the prompt is the one the first answer was built from");
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id).map((m) => m.content), [
    "capital of France?",
    "Paris",
    "population?",
    "roughly 2.1 million",
  ]);
  assert.ok(again.assistant.id > second.assistant.id);
});

test("a failed regeneration keeps the old reply, and regenerate retries a message the bot never answered", async () => {
  const { chat, bot, reply } = setup();
  const conv = chat.start(LOCAL_OWNER, bot.id);
  await assert.rejects(chat.regenerate(LOCAL_OWNER, conv.id), code("invalid"));

  reply(["first try"]);
  await chat.send(LOCAL_OWNER, conv.id, "question");
  reply(async () => {
    throw new Error("provider down");
  });
  await assert.rejects(chat.regenerate(LOCAL_OWNER, conv.id), /provider down/);
  reply(["  "]);
  await assert.rejects(chat.regenerate(LOCAL_OWNER, conv.id), code("empty_reply"));
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id).map((m) => m.content), ["question", "first try"]);

  reply(async () => {
    throw new Error("down again");
  });
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "unanswered"), /down again/);
  reply(["late answer"]);
  await chat.regenerate(LOCAL_OWNER, conv.id);
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id).map((m) => m.content), ["question", "first try", "unanswered", "late answer"]);
});

test("a regeneration that is stopped replaces the old reply with the partial one", async () => {
  const { db, bots, bot } = setup();
  let run: (req: Req) => Promise<{ text: string }> = async () => ({ text: "full answer" });
  const chat = createChat(db, bots, { run: (_o, _s, req) => run(req) });
  const conv = chat.start(LOCAL_OWNER, bot.id);
  await chat.send(LOCAL_OWNER, conv.id, "q");

  run = stoppable(["half"]);
  const pending = chat.regenerate(LOCAL_OWNER, conv.id);
  chat.stop(LOCAL_OWNER, conv.id);
  await pending;
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id).map((m) => [m.content, m.stopped]), [["q", false], ["half", true]]);
});

test("editing a sent message drops it and everything after, then answers the new text from the earlier history", async () => {
  const { chat, bot, calls, reply } = setup();
  const conv = chat.start(LOCAL_OWNER, bot.id);
  reply(["A1"]);
  await chat.send(LOCAL_OWNER, conv.id, "first");
  reply(["A2"]);
  const second = await chat.send(LOCAL_OWNER, conv.id, "second");
  reply(["A3"]);
  await chat.send(LOCAL_OWNER, conv.id, "third");

  reply(["A2 edited"]);
  const edited = await chat.edit(LOCAL_OWNER, conv.id, second.user.id, "  second, reworded ");
  assert.equal(edited.user.content, "second, reworded");
  assert.equal(
    calls[3]![2].prompt,
    "You are a helpful bot.\n\nConversation so far:\nUser: first\n\nAssistant: A1\n\nThe user's new message:\n\nsecond, reworded",
  );
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id).map((m) => m.content), ["first", "A1", "second, reworded", "A2 edited"]);

  const all = chat.messages(LOCAL_OWNER, conv.id);
  await assert.rejects(chat.edit(LOCAL_OWNER, conv.id, all[1]!.id, "nope"), code("invalid"));
  await assert.rejects(chat.edit(LOCAL_OWNER, conv.id, 999_999, "nope"), code("not_found"));
  await assert.rejects(chat.edit(LOCAL_OWNER, conv.id, all[0]!.id, "   "), code("invalid"));
  await assert.rejects(chat.edit(BOB, conv.id, all[0]!.id, "mine now"), code("not_found"));
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id), all, "the rejected edits changed nothing");
});

test("buildPrompt: instructions, then as much recent history as fits, then the new message", () => {
  assert.equal(buildPrompt("", [], "hi"), "hi");
  assert.equal(buildPrompt("Be brief.", [], "hi"), "Be brief.\n\nhi");

  const turn = (role: "user" | "assistant", content: string) => ({ role, content });
  const long = "z".repeat(30_000);
  const prompt = buildPrompt("", [turn("user", "oldest"), turn("assistant", long), turn("user", long), turn("assistant", "newest")], "now");
  assert.ok(!prompt.includes("oldest"), "the oldest turns are dropped first");
  assert.ok(prompt.includes("Assistant: newest") && prompt.endsWith("now"));
  assert.ok(prompt.length < 65_000);
});

test("a chat can be renamed, and an empty or overlong name is refused", async () => {
  const { chat, bot } = setup();
  const conv = chat.start(LOCAL_OWNER, bot.id);
  await chat.send(LOCAL_OWNER, conv.id, "first words");

  chat.update(LOCAL_OWNER, conv.id, { title: "  Trip plan  " });
  assert.deepEqual(chat.list(LOCAL_OWNER, bot.id).map((c) => [c.title, c.preview]), [["Trip plan", "first words"]]);

  assert.throws(() => chat.update(LOCAL_OWNER, conv.id, { title: "   " }), code("invalid"));
  assert.throws(() => chat.update(LOCAL_OWNER, conv.id, { title: "x".repeat(201) }), code("invalid"));
  assert.equal(chat.list(LOCAL_OWNER, bot.id)[0]!.title, "Trip plan");

  chat.update(LOCAL_OWNER, conv.id, { title: null });
  assert.equal(chat.list(LOCAL_OWNER, bot.id)[0]!.title, null);
});

test("an archived chat leaves the normal list, stays in the archived list with its messages, and can come back", async () => {
  const { chat, bot } = setup();
  const keep = chat.start(LOCAL_OWNER, bot.id);
  const old = chat.start(LOCAL_OWNER, bot.id);
  await chat.send(LOCAL_OWNER, old.id, "old news");

  chat.update(LOCAL_OWNER, old.id, { archived: true });
  assert.deepEqual(chat.list(LOCAL_OWNER, bot.id).map((c) => c.id), [keep.id]);
  const archived = chat.list(LOCAL_OWNER, bot.id, { archived: true });
  assert.deepEqual(archived.map((c) => [c.id, c.archived, c.preview]), [[old.id, true, "old news"]]);
  assert.equal(chat.messages(LOCAL_OWNER, old.id).length, 2);

  chat.update(LOCAL_OWNER, old.id, { archived: false });
  assert.deepEqual(chat.list(LOCAL_OWNER, bot.id).map((c) => c.id), [old.id, keep.id]);
  assert.deepEqual(chat.list(LOCAL_OWNER, bot.id, { archived: true }), []);
});

test("deleting a chat removes its messages, and another owner's chat cannot be touched", async () => {
  const { chat, db, bot } = setup();
  const conv = chat.start(LOCAL_OWNER, bot.id);
  const other = chat.start(LOCAL_OWNER, bot.id);
  await chat.send(LOCAL_OWNER, conv.id, "bye");
  await chat.send(LOCAL_OWNER, other.id, "stay");

  assert.throws(() => chat.remove(BOB, conv.id), code("not_found"));
  assert.throws(() => chat.update(BOB, conv.id, { title: "mine now" }), code("not_found"));
  assert.equal(chat.list(LOCAL_OWNER, bot.id).length, 2);

  chat.remove(LOCAL_OWNER, conv.id);
  assert.deepEqual(chat.list(LOCAL_OWNER, bot.id).map((c) => c.id), [other.id]);
  assert.throws(() => chat.messages(LOCAL_OWNER, conv.id), code("not_found"));
  assert.equal((db.prepare("SELECT count(*) AS n FROM messages WHERE conversation_id = ?").get(conv.id) as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT count(*) AS n FROM messages WHERE conversation_id = ?").get(other.id) as { n: number }).n, 2);
  assert.throws(() => chat.remove(LOCAL_OWNER, conv.id), code("not_found"));
});

test("a chat the bot is answering in cannot be deleted", async () => {
  const { chat, bot, reply } = setup();
  const conv = chat.start(LOCAL_OWNER, bot.id);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  reply(async () => {
    await gate;
    return ["done"];
  });
  const sending = chat.send(LOCAL_OWNER, conv.id, "slow one");
  await new Promise((r) => setTimeout(r, 20));
  assert.throws(() => chat.remove(LOCAL_OWNER, conv.id), code("busy"));
  release();
  await sending;
  chat.remove(LOCAL_OWNER, conv.id);
});
