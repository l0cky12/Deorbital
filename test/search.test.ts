import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { migrate } from "../src/db/migrate.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { MARK_END, MARK_START, createSearch, toMatchQuery } from "../src/search/search.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const BOB = "bob" as OwnerId;

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-search-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup() {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const bot = bots.create(LOCAL_OWNER, { name: "Helper", instructions: "x", selection: { providerId: provider.id, model: "sonnet" }, tools: [] });
  const chat = createChat(db, bots, { run: async () => ({ text: "ok" }) });
  const search = createSearch(db);
  /** A conversation holding these messages, alternating user and assistant. */
  const converse = (...texts: string[]) => {
    const conv = chat.start(LOCAL_OWNER, bot.id);
    texts.forEach((content, i) =>
      db.prepare("INSERT INTO messages (owner_id, conversation_id, role, content) VALUES (?, ?, ?, ?)").run(LOCAL_OWNER, conv.id, i % 2 ? "assistant" : "user", content),
    );
    return conv;
  };
  return { db, vault, bots, bot, chat, search, converse };
}

test("a search finds the conversation and the matching message, with the match marked in a snippet", () => {
  const { search, converse, chat } = setup();
  const pasta = converse("How long do I boil pasta?", "About ten minutes, until al dente.");
  converse("What is the capital of France?", "Paris.");

  const hits = search.search(LOCAL_OWNER, "boil pasta");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.conversationId, pasta.id);
  const [first] = chat.messages(LOCAL_OWNER, pasta.id);
  assert.equal(hits[0]!.messageId, first!.id);
  assert.equal(hits[0]!.role, "user");
  assert.equal(hits[0]!.snippet, `How long do I ${MARK_START}boil${MARK_END} ${MARK_START}pasta${MARK_END}?`);
});

test("every word must match, in any order, and the last word matches as a prefix while typing", () => {
  const { search, converse } = setup();
  const a = converse("deploy the staging server tonight");
  converse("the server is down");
  assert.deepEqual(search.search(LOCAL_OWNER, "server deploy").map((h) => h.conversationId), [a.id]);
  assert.deepEqual(search.search(LOCAL_OWNER, "deploy stag").map((h) => h.conversationId), [a.id]);
  assert.equal(search.search(LOCAL_OWNER, "deploy production").length, 0);
});

test("case and accents do not matter, and a typed prefix does not drift to look-alike words", () => {
  const { search, converse } = setup();
  const c = converse("I was running late to the café");
  assert.equal(search.search(LOCAL_OWNER, "RUN")[0]?.conversationId, c.id);
  assert.equal(search.search(LOCAL_OWNER, "cafe")[0]?.conversationId, c.id);
  converse("parboil the potatoes");
  assert.deepEqual(search.search(LOCAL_OWNER, "pas"), [], "'pas' must not match 'parboil'");
});

test("a conversation appears once, with its best-matching message", () => {
  const { search, converse } = setup();
  const c = converse("kubernetes", "kubernetes kubernetes kubernetes everywhere", "more kubernetes");
  const hits = search.search(LOCAL_OWNER, "kubernetes");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.conversationId, c.id);
});

test("text that is query syntax to FTS5 is searched for, never run as a query", () => {
  const { search, converse } = setup();
  const c = converse('she said "AND" then NEAR( OR * ^ - : column:body');
  for (const q of ['"', "AND", "NEAR(", "OR *", "^", "-", "column:body", 'say "and', "(", "a OR", "'; DROP TABLE messages; --"]) {
    assert.doesNotThrow(() => search.search(LOCAL_OWNER, q), q);
  }
  assert.equal(search.search(LOCAL_OWNER, "AND")[0]?.conversationId, c.id);
  assert.deepEqual(search.search(LOCAL_OWNER, "   "), []);
  assert.deepEqual(search.search(LOCAL_OWNER, "?!*"), []);
  assert.equal(toMatchQuery("a b"), '"a" "b"*');
});

test("a search only returns the asking owner's conversations", () => {
  const { search, converse, db, vault, bots } = setup();
  converse("my secret launch plan");
  const provider = vault.add(BOB, { name: "claude", kind: "claude_cli" });
  const bobBot = bots.create(BOB, { name: "Helper", instructions: "x", selection: { providerId: provider.id, model: "sonnet" }, tools: [] });
  const bobChat = createChat(db, bots, { run: async () => ({ text: "ok" }) }).start(BOB, bobBot.id);
  db.prepare("INSERT INTO messages (owner_id, conversation_id, role, content) VALUES (?, ?, 'user', 'bob launch notes')").run(BOB, bobChat.id);

  assert.deepEqual(search.search(BOB, "launch").map((h) => h.conversationId), [bobChat.id]);
  assert.equal(search.search(LOCAL_OWNER, "launch").length, 1);
  assert.equal(search.search(LOCAL_OWNER, "bob").length, 0);
});

test("the index follows writes: a new message is found at once, an edit replaces the old text, a delete removes it", async () => {
  const { search, db, chat, bot } = setup();
  const conv = chat.start(LOCAL_OWNER, bot.id);
  await chat.send(LOCAL_OWNER, conv.id, "tell me about zebras");
  assert.equal(search.search(LOCAL_OWNER, "zebras").length, 1);

  db.prepare("UPDATE messages SET content = 'tell me about giraffes' WHERE conversation_id = ? AND role = 'user'").run(conv.id);
  assert.equal(search.search(LOCAL_OWNER, "zebras").length, 0);
  assert.equal(search.search(LOCAL_OWNER, "giraffes").length, 1);

  db.prepare("DELETE FROM messages WHERE conversation_id = ? AND role = 'user'").run(conv.id);
  assert.equal(search.search(LOCAL_OWNER, "giraffes").length, 0);
});

test("deleting a conversation or a bot removes its messages from search", () => {
  const { search, db, converse, bot } = setup();
  const gone = converse("find the albatross");
  const stays = converse("find the albatross too");
  db.prepare("DELETE FROM conversations WHERE id = ?").run(gone.id);
  assert.deepEqual(search.search(LOCAL_OWNER, "albatross").map((h) => h.conversationId), [stays.id]);
  db.prepare("DELETE FROM bots WHERE id = ?").run(bot.id);
  assert.equal(search.search(LOCAL_OWNER, "albatross").length, 0);
  assert.equal((db.prepare("SELECT count(*) AS n FROM message_search").get() as { n: number }).n, 0);
});

test("rebuild brings back an index that was lost or stale", () => {
  const { search, db, converse } = setup();
  converse("alpha beta", "gamma");
  db.exec("DELETE FROM message_search");
  assert.equal(search.search(LOCAL_OWNER, "alpha").length, 0);
  assert.equal(search.rebuild(), 2);
  assert.equal(search.search(LOCAL_OWNER, "alpha").length, 1);
  assert.equal(search.rebuild(), 2, "rebuilding twice does not duplicate anything");
  assert.equal((db.prepare("SELECT count(*) AS n FROM message_search").get() as { n: number }).n, 2);
});

test("messages that existed before the search migration are indexed when it runs", () => {
  const { db, search, converse } = setup();
  const c = converse("an old message about quokkas");
  db.exec("DROP TRIGGER message_search_insert; DROP TRIGGER message_search_update; DROP TRIGGER message_search_delete; DROP TABLE message_search");
  db.prepare("DELETE FROM schema_migrations WHERE name LIKE '%search.sql'").run();
  assert.deepEqual(migrate(db), ["0009_search.sql"]);
  assert.deepEqual(search.search(LOCAL_OWNER, "quokkas").map((h) => h.conversationId), [c.id]);
});
