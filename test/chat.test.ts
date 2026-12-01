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
