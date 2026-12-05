import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import type { ToolName } from "../src/bots/tools.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { listActivity } from "../src/activity/log.ts";
import { createMemories, MAX_BOT_CHARS, MAX_ENTRY_CHARS, MemoryError, RECALL_BUDGET_CHARS, RECALL_LIMIT } from "../src/memory/memory.ts";
import { migrate } from "../src/db/migrate.ts";
import { setRule } from "../src/approvals/approvals.ts";
import { renderRecall } from "../src/memory/memory.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createSearch } from "../src/search/search.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createSettingsApi } from "../src/web/settings.ts";

let tmp: string;
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-memory-"));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  rmSync(tmp, { recursive: true, force: true });
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Wire = { messages: { role: string; content?: string | null }[]; tools?: { function: { name: string } }[] };
type Reply = Record<string, unknown>;

/** A stand-in OpenRouter. `answer` sees each request body and returns the assistant message to send back. */
async function stubOpenRouter(answer: (body: Wire) => Reply) {
  const seen: Wire[] = [];
  const base = await listen(
    createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const wire = JSON.parse(body) as Wire;
        seen.push(wire);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: answer(wire) }] }));
      });
    }),
  );
  return { base, seen };
}

const toolCall = (id: string, args: unknown): Reply => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name: "memory", arguments: JSON.stringify(args) } }],
});
const lastTool = (w: Wire) => w.messages.findLast((m) => m.role === "tool")?.content ?? undefined;
const parse = (s: string) => JSON.parse(s) as { ok: boolean; [k: string]: any };

function setup(tools: ToolName[] = ["memory"], openRouterBase = "http://127.0.0.1:1") {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const mk = (name: string, t: ToolName[] = tools) =>
    bots.create(LOCAL_OWNER, { name, instructions: "Be brief.", selection: { providerId: provider.id, model: "stub" }, tools: t });
  const memories = createMemories(db);
  const toolbox = createToolbox(db, { memories, approvalPollMs: 5 });
  const providers = createProviders(db, vault, { openRouter: { baseUrl: openRouterBase } });
  const chat = createChat(db, bots, providers, toolbox, {}, memories);
  return { db, vault, bots, mk, memories, toolbox, chat, providers };
}

/** What every bot is offered here: every tool, less delegate and MCP, which this file wires no handoffs or servers for. */
const EVERY_TOOL = ["web_search", "web_browse", "http_request", "workspace_files", "ask_user", "memory"];

test("memories are per bot, searchable, newest first, and capped per entry and per bot", () => {
  const { mk, memories } = setup();
  const a = mk("A");
  const b = mk("B");
  memories.add(LOCAL_OWNER, a.id, "Likes tea, not coffee");
  memories.add(LOCAL_OWNER, a.id, "Sister is called Maya");
  memories.add(LOCAL_OWNER, b.id, "Only bot B knows this tea fact");

  assert.deepEqual(memories.list(LOCAL_OWNER, a.id).map((m) => m.content), ["Sister is called Maya", "Likes tea, not coffee"]);
  assert.deepEqual(memories.list(LOCAL_OWNER, a.id, { query: "TEA" }).map((m) => m.content), ["Likes tea, not coffee"], "case-insensitive, and never another bot's");
  assert.deepEqual(memories.list(LOCAL_OWNER, a.id, { query: "tea maya" }), [], "every word must match");
  memories.add(LOCAL_OWNER, a.id, "100% sure");
  assert.deepEqual(memories.list(LOCAL_OWNER, a.id, { query: "100%" }).map((m) => m.content), ["100% sure"]);
  assert.deepEqual(memories.list(LOCAL_OWNER, a.id, { query: "%" }), [], "a query with no word in it finds nothing, not everything");
  assert.deepEqual(memories.list(LOCAL_OWNER, a.id, { query: "  " }).length, 3, "a blank query lists everything");

  assert.throws(() => memories.add(LOCAL_OWNER, a.id, "x".repeat(MAX_ENTRY_CHARS + 1)), (e) => e instanceof MemoryError && e.code === "invalid");
  assert.throws(() => memories.add(LOCAL_OWNER, a.id, "   "), (e) => e instanceof MemoryError && e.code === "invalid");

  const full = mk("Full");
  const per = MAX_ENTRY_CHARS;
  for (let i = 0; i < MAX_BOT_CHARS / per; i++) memories.add(LOCAL_OWNER, full.id, "y".repeat(per));
  assert.throws(() => memories.add(LOCAL_OWNER, full.id, "one more"), (e) => e instanceof MemoryError && e.code === "full");
  assert.equal(memories.usage(LOCAL_OWNER, full.id).usedChars, MAX_BOT_CHARS);
  const first = memories.list(LOCAL_OWNER, full.id)[0]!;
  assert.throws(() => memories.update(LOCAL_OWNER, first.id, "z".repeat(per) + "!"), MemoryError, "an edit cannot grow past the cap either");
  assert.equal(memories.update(LOCAL_OWNER, first.id, "shorter").content, "shorter");
  memories.add(LOCAL_OWNER, full.id, "now there is room");
});

test("memories belong to one owner and go when the bot goes", () => {
  const { db, mk, memories, bots } = setup();
  const bot = mk("A");
  const m = memories.add(LOCAL_OWNER, bot.id, "mine");
  const stranger = "someone-else" as OwnerId;
  assert.deepEqual(memories.list(stranger, bot.id), []);
  assert.equal(memories.remove(stranger, m.id), false);
  assert.throws(() => memories.update(stranger, m.id, "hijack"), (e) => e instanceof MemoryError && e.code === "not_found");
  assert.equal(memories.list(LOCAL_OWNER, bot.id)[0]!.content, "mine");

  bots.remove(LOCAL_OWNER, bot.id);
  assert.equal((db.prepare("SELECT count(*) AS n FROM memories").get() as { n: number }).n, 0);
});

test("the memory tool: remember, search, forget, and a bot can only reach its own", async () => {
  const { toolbox, mk, memories } = setup();
  const a = mk("A");
  const b = mk("B");
  const setA = toolbox.forBot(LOCAL_OWNER, a, undefined, { source: "chat" })!;
  assert.deepEqual(setA.definitions.map((d) => d.name), EVERY_TOOL);

  const saved = parse(await setA.call("memory", { op: "remember", content: "  Prefers metric units " }));
  assert.equal(saved.ok, true);
  assert.equal(memories.list(LOCAL_OWNER, a.id)[0]!.content, "Prefers metric units");

  const listed = parse(await setA.call("memory", { op: "list", query: "metric" }));
  assert.deepEqual(listed.memories.map((m: { content: string }) => m.content), ["Prefers metric units"]);
  assert.deepEqual(parse(await setA.call("memory", { op: "list", query: "nothing" })).memories, []);

  const otherId = memories.add(LOCAL_OWNER, b.id, "B's secret").id;
  const refused = parse(await setA.call("memory", { op: "forget", id: otherId }));
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "not_found");
  assert.equal(memories.list(LOCAL_OWNER, b.id).length, 1, "bot A cannot forget bot B's memory");

  assert.equal(parse(await setA.call("memory", { op: "forget", id: saved.id })).ok, true);
  assert.deepEqual(memories.list(LOCAL_OWNER, a.id), []);

  assert.equal(parse(await setA.call("memory", { op: "remember", content: "x".repeat(MAX_ENTRY_CHARS + 1) })).reason, "invalid");
  assert.equal(parse(await setA.call("memory", { op: "dance" })).reason, "invalid_input");
  assert.equal(parse(await setA.call("memory", { op: "forget", id: "1" })).reason, "invalid_input");
});

test("the activity log shows a short memory whole, and says when a long one was shortened", async () => {
  const { db, toolbox, mk } = setup();
  const a = mk("A");
  const set = toolbox.forBot(LOCAL_OWNER, a, undefined, { source: "chat" })!;
  const long = "Lives in Lisbon and prefers meetings after ten in the morning, never on Fridays, and always in Portuguese";
  await set.call("memory", { op: "remember", content: "Prefers metric units" });
  await set.call("memory", { op: "remember", content: long });

  assert.deepEqual(listActivity(db, { ownerId: LOCAL_OWNER, botId: a.id }).map((e) => (e.detail as { summary: string }).summary), [
    `Remember: ${long.slice(0, 80)}… (${long.length} characters)`,
    "Remember: Prefers metric units",
  ]);
});

const seenPrompt = (w: Wire) => JSON.stringify(w.messages);

test("the cap is 2000 characters, enforced when a note is added and when it is edited", () => {
  const { mk, memories } = setup();
  const bot = mk("A");
  assert.equal(MAX_ENTRY_CHARS, 2000);
  const note = memories.add(LOCAL_OWNER, bot.id, "x".repeat(2000));
  assert.equal(note.content.length, 2000);
  assert.throws(() => memories.add(LOCAL_OWNER, bot.id, "x".repeat(2001)), (e) => e instanceof MemoryError && e.code === "invalid");
  assert.throws(() => memories.update(LOCAL_OWNER, note.id, "y".repeat(2001)), (e) => e instanceof MemoryError && e.code === "invalid");
});

test("search ranks the better match first, and the index follows edits, deletes and the bot", () => {
  const { db, mk, memories, bots } = setup();
  const bot = mk("A");
  const other = mk("B");
  memories.add(LOCAL_OWNER, bot.id, "Maya likes green tea");
  const best = memories.add(LOCAL_OWNER, bot.id, "Maya's birthday is in March");
  memories.add(LOCAL_OWNER, bot.id, "Her sister Maya lives in Oslo and Maya works at a bakery");
  memories.add(LOCAL_OWNER, other.id, "Maya birthday March: only bot B has this one");

  assert.equal(memories.list(LOCAL_OWNER, bot.id, { query: "maya birthday march" })[0]!.id, best.id);
  assert.deepEqual(memories.list(LOCAL_OWNER, bot.id, { query: "maya birthday march" }).map((m) => m.content), [best.content]);
  assert.equal(memories.recall(LOCAL_OWNER, bot.id, "When is Maya's birthday? Is it in March?")[0]!.id, best.id, "recall ranks the same way");
  assert.deepEqual(memories.list(LOCAL_OWNER, bot.id, { query: "mar" }).map((m) => m.id), [best.id], "the last word may be a start of one");
  assert.equal(memories.list(LOCAL_OWNER, bot.id, { query: "teas" }).length, 1, "stems match: teas finds tea");

  memories.update(LOCAL_OWNER, best.id, "Maya's birthday moved to June");
  assert.deepEqual(memories.list(LOCAL_OWNER, bot.id, { query: "march" }), []);
  assert.deepEqual(memories.list(LOCAL_OWNER, bot.id, { query: "june" }).map((m) => m.id), [best.id]);
  assert.equal(memories.remove(LOCAL_OWNER, best.id), true);
  assert.deepEqual(memories.list(LOCAL_OWNER, bot.id, { query: "june" }), []);
  db.exec("INSERT INTO memories_fts (memories_fts, rank) VALUES ('integrity-check', 1)");

  bots.remove(LOCAL_OWNER, bot.id);
  db.exec("INSERT INTO memories_fts (memories_fts, rank) VALUES ('integrity-check', 1)");
  assert.equal(memories.list(LOCAL_OWNER, other.id, { query: "maya" }).length, 1, "another bot's notes stay");
});

test("search syntax typed by a person is searched for, never run, and never throws", () => {
  const { mk, memories } = setup();
  const bot = mk("A");
  memories.add(LOCAL_OWNER, bot.id, "Keep the NEAR rule and the AND rule");
  const hostile = ['"', '""', "tea\" OR \"x", "AND", "OR OR", "NOT tea", "NEAR(a b)", "(", ")", "*", "tea*", "content:tea", "^tea", "-tea", "a b -", "{x}", "'; DROP TABLE memories; --", "\u0000", "%", "_", "ünïcode ☕"];
  for (const text of hostile) {
    assert.doesNotThrow(() => memories.list(LOCAL_OWNER, bot.id, { query: text }), text);
    assert.doesNotThrow(() => memories.recall(LOCAL_OWNER, bot.id, text), text);
  }
  assert.equal(memories.list(LOCAL_OWNER, bot.id, { query: "near and" }).length, 1, "the words AND and NEAR are words");
  memories.add(LOCAL_OWNER, bot.id, "Dessert: cr\u00e8me br\u00fbl\u00e9e");
  assert.equal(memories.list(LOCAL_OWNER, bot.id, { query: "cre\u0300me" }).length, 1, "accents typed as base letter plus mark find the same note");
  assert.equal(memories.recall(LOCAL_OWNER, bot.id, "I love Cre\u0300me brul\u00e9e").length, 1);
  assert.equal(memories.list(LOCAL_OWNER, bot.id).length, 2, "and nothing was dropped");
});

test("recall keeps at most five notes and about 1500 characters, and cuts a lone long note to fit", () => {
  const { mk, memories } = setup();
  const bot = mk("A");
  for (let i = 0; i < 8; i++) memories.add(LOCAL_OWNER, bot.id, `alpha note ${i} ${"z".repeat(380)}`);
  const kept = memories.recall(LOCAL_OWNER, bot.id, "tell me about alpha");
  assert.ok(kept.length <= RECALL_LIMIT);
  assert.ok(kept.reduce((n, m) => n + m.content.length, 0) <= RECALL_BUDGET_CHARS);
  assert.equal(kept.length, 3, "three whole notes fit, a fourth would not");
  const body = (notes: typeof kept) => renderRecall(notes).split("\n").slice(2).join("\n");
  assert.ok(body(kept).length <= RECALL_BUDGET_CHARS, "the budget counts what the block holds, bullets included");

  const lines = mk("Lines");
  memories.add(LOCAL_OWNER, lines.id, `delta ${"a\nb\n".repeat(450)}`);
  assert.ok(body(memories.recall(LOCAL_OWNER, lines.id, "delta")).length <= RECALL_BUDGET_CHARS, "a note with many line breaks still fits");

  const few = mk("B");
  for (let i = 0; i < 8; i++) memories.add(LOCAL_OWNER, few.id, `beta ${i}`);
  assert.equal(memories.recall(LOCAL_OWNER, few.id, "beta").length, RECALL_LIMIT, "short notes stop at five");

  const long = mk("C");
  memories.add(LOCAL_OWNER, long.id, "gamma ".repeat(330));
  const [only] = memories.recall(LOCAL_OWNER, long.id, "gamma");
  assert.ok(body([only!]).length <= RECALL_BUDGET_CHARS && only!.content.endsWith("…"));
  assert.equal(memories.list(LOCAL_OWNER, long.id)[0]!.content.length, 1979, "the stored note is whole");
});

test("a new chat gets the notes that match its first message, under Relevant memories, and keeps them", async () => {
  const { base, seen } = await stubOpenRouter(() => ({ role: "assistant", content: "ok" }));
  const { mk, memories, chat } = setup(["memory"], base);
  const bot = mk("A");
  const other = mk("B");
  memories.add(LOCAL_OWNER, bot.id, "The owner's dog is called Biscuit");
  memories.add(LOCAL_OWNER, bot.id, "The owner dislikes broccoli");
  memories.add(LOCAL_OWNER, other.id, "Biscuit belongs to bot B's owner alone");

  const conv = chat.start(LOCAL_OWNER, bot.id);
  await chat.send(LOCAL_OWNER, conv.id, "What should I feed Biscuit?");
  const first = seenPrompt(seen[0]!);
  assert.match(first, /Relevant memories/);
  assert.match(first, /dog is called Biscuit/);
  assert.doesNotMatch(first, /broccoli|bot B/, "only matching notes, and only this bot's");

  await chat.send(LOCAL_OWNER, conv.id, "Thanks, and what about treats?");
  assert.match(seenPrompt(seen[1]!), /dog is called Biscuit/, "a later turn keeps what the chat started with");
});

test("an edit shows in the chat's next turn, but the search still uses the chat's first message", async () => {
  const { base, seen } = await stubOpenRouter(() => ({ role: "assistant", content: "ok" }));
  const { mk, memories, chat } = setup(["memory"], base);
  const bot = mk("A");
  const note = memories.add(LOCAL_OWNER, bot.id, "Biscuit eats salmon");
  const conv = chat.start(LOCAL_OWNER, bot.id);
  await chat.send(LOCAL_OWNER, conv.id, "Feed Biscuit?");
  memories.update(LOCAL_OWNER, note.id, "Biscuit eats chicken");
  await chat.send(LOCAL_OWNER, conv.id, "Anything about water bowls?");
  assert.match(seenPrompt(seen[1]!), /Biscuit eats chicken/);
  assert.doesNotMatch(seenPrompt(seen[1]!), /salmon/);
});

test("recall waits for what the memory tool would wait for: no notes for a run someone else's message started, or under an approval or block rule", async () => {
  const { base, seen } = await stubOpenRouter(() => ({ role: "assistant", content: "ok" }));
  const { db, mk, memories, chat, bots } = setup(["memory"], base);
  const bot = mk("A");
  memories.add(LOCAL_OWNER, bot.id, "The vault code is swordfish");
  const ask = (source?: "chat" | "schedule" | "wake" | "watch" | "trigger" | "handoff") => chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, bot.id).id, "vault code?", { source });
  await ask("wake");
  await ask("watch");
  await ask("trigger");
  await ask("handoff");
  for (const w of seen) assert.doesNotMatch(seenPrompt(w), /swordfish/, "an outside message cannot pull the notes out unapproved");
  await ask("chat");
  await ask("schedule");
  assert.match(seenPrompt(seen.at(-2)!), /swordfish/);
  assert.match(seenPrompt(seen.at(-1)!), /swordfish/);

  const before = seen.length;
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "memory", rule: "approval" });
  await ask();
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "memory", rule: "block" });
  await ask();
  for (const w of seen.slice(before)) assert.doesNotMatch(seenPrompt(w), /swordfish/);
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "memory", rule: "allow" });
  await ask();
  assert.match(seenPrompt(seen.at(-1)!), /swordfish/, "an explicit allow recalls");

  bots.update(LOCAL_OWNER, bot.id, { toolScope: ["web_search"] });
  await ask();
  assert.doesNotMatch(seenPrompt(seen.at(-1)!), /swordfish/, "a bot scoped away from memory gets no notes");
});

test("nothing is added to the prompt when no note matches, when the chat has memory off, or when the bot cannot use memory", async () => {
  const { base, seen } = await stubOpenRouter(() => ({ role: "assistant", content: "ok" }));
  const { mk, memories, chat } = setup(["memory"], base);
  const bot = mk("A");
  const bare = mk("No tool", ["web_search"]);
  memories.add(LOCAL_OWNER, bot.id, "The password is swordfish");
  memories.add(LOCAL_OWNER, bare.id, "The password is swordfish");

  await chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, bot.id).id, "hello");
  const off = chat.start(LOCAL_OWNER, bot.id);
  chat.setMemory(LOCAL_OWNER, off.id, false);
  await chat.send(LOCAL_OWNER, off.id, "what is the password?");
  await chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, bare.id).id, "what is the password?");
  await chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, mk("Empty").id).id, "what is the password?");
  for (const w of seen) assert.doesNotMatch(seenPrompt(w), /swordfish|Relevant memories/);
  await chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, bot.id).id, "what is the password?");
  assert.match(seenPrompt(seen.at(-1)!), /Relevant memories[\s\S]*swordfish/, "the same message does recall it once memory is on");
});

test("notes stored before the full-text index existed are indexed by the migration, whole and unchanged", () => {
  const { db, mk, memories } = setup();
  const bot = mk("A");
  db.exec("DROP TRIGGER memories_fts_insert; DROP TRIGGER memories_fts_update; DROP TRIGGER memories_fts_delete; DROP TABLE memories_fts");
  db.prepare("DELETE FROM schema_migrations WHERE name = '0032_memory_fts.sql'").run();
  const insert = db.prepare("INSERT INTO memories (owner_id, bot_id, content, created_at, updated_at) VALUES (?, ?, ?, '2025-01-02T03:04:05.000Z', '2025-01-03T03:04:05.000Z')");
  const long = `quokka ${"q".repeat(2993)}`;
  for (const text of ["Cafe owner likes crème brûlée", "Sister is called Maya", long]) insert.run(LOCAL_OWNER, bot.id, text);
  const before = memories.list(LOCAL_OWNER, bot.id);

  assert.deepEqual(migrate(db), ["0032_memory_fts.sql"]);
  assert.deepEqual(memories.list(LOCAL_OWNER, bot.id), before, "nothing was lost, moved or cut");
  assert.equal(before.find((m) => m.content.startsWith("quokka"))!.content.length, 3000, "an over-length note is kept, not truncated");
  assert.deepEqual(memories.list(LOCAL_OWNER, bot.id, { query: "maya" }).map((m) => m.content), ["Sister is called Maya"]);
  assert.equal(memories.list(LOCAL_OWNER, bot.id, { query: "quokka" }).length, 1);
  assert.equal(memories.list(LOCAL_OWNER, bot.id, { query: "creme brulee" }).length, 1, "accents do not get in the way");
  db.exec("INSERT INTO memories_fts (memories_fts, rank) VALUES ('integrity-check', 1)");
  assert.throws(() => memories.update(LOCAL_OWNER, before.find((m) => m.content.startsWith("quokka"))!.id, `${long}!`), MemoryError, "it can only be edited down to the cap");
});

test("a chat with memory off is not offered the memory tool, and the other tools stay", async () => {
  const stub = await stubOpenRouter(() => ({ role: "assistant", content: "ok" }));
  const { mk, chat } = setup(["memory", "workspace_files"], stub.base);
  const bot = mk("A");
  const on = chat.start(LOCAL_OWNER, bot.id);
  const off = chat.start(LOCAL_OWNER, bot.id);
  assert.equal(on.memory, true);
  assert.deepEqual(chat.setMemory(LOCAL_OWNER, off.id, false), { id: off.id, memory: false });

  await chat.send(LOCAL_OWNER, on.id, "hi");
  await chat.send(LOCAL_OWNER, off.id, "hi");
  assert.deepEqual(stub.seen[0]!.tools!.map((t) => t.function.name), EVERY_TOOL);
  assert.deepEqual(stub.seen[1]!.tools!.map((t) => t.function.name), EVERY_TOOL.filter((t) => t !== "memory"));
  assert.deepEqual(chat.list(LOCAL_OWNER, bot.id).map((c) => [c.id, c.memory]).sort(), [[on.id, true], [off.id, false]].sort());

  chat.setMemory(LOCAL_OWNER, off.id, true);
  await chat.send(LOCAL_OWNER, off.id, "again");
  assert.deepEqual(stub.seen[2]!.tools!.map((t) => t.function.name), EVERY_TOOL);

});

async function call(base: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, { method, headers: { "Content-Type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : undefined }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test("end to end over HTTP: the bot remembers in one chat, the owner edits and forgets, and a memory-off chat is blind to it", async () => {
  const stub = await stubOpenRouter((w) => {
    const result = lastTool(w);
    if (result) return { role: "assistant", content: `tool said ${result}` };
    const text = w.messages.findLast((m) => m.role === "user")!.content;
    if (text?.endsWith("remember")) return toolCall("c1", { op: "remember", content: "Owner has a dog named Biscuit" });
    if (text?.endsWith("recall")) return toolCall("c2", { op: "list", query: "dog" });
    return { role: "assistant", content: "plain" };
  });
  const s = setup(["memory"], stub.base);
  const bot = s.mk("A");
  const settings = createSettingsApi({ vault: s.vault, bots: s.bots, providers: s.providers });
  const base = await listen(
    createWebServer({
      owner: LOCAL_OWNER,
      auth: noSignIn(s.db),
      bots: s.bots,
      chat: s.chat,
      settings,
      schedules: createSchedulesApi({ scheduler: createScheduler(s.db, createQueue(s.db), s.bots) }),
      approvals: createApprovalsApi({ db: s.db, bots: s.bots }),
      memories: createMemoriesApi({ memories: s.memories, bots: s.bots }),
      search: createSearch(s.db),
      assets: {},
      allowedHosts: ["127.0.0.1"],
    }),
  );

  const conv = (await call(base, "POST", `/api/bots/${bot.id}/conversations`, {})).json;
  assert.equal(conv.memory, true);
  await call(base, "POST", `/api/conversations/${conv.id}/messages`, { content: "remember" });

  const shown = (await call(base, "GET", `/api/bots/${bot.id}/memories`)).json;
  assert.deepEqual(shown.memories.map((m: { content: string }) => m.content), ["Owner has a dog named Biscuit"]);
  assert.equal(shown.usedChars, "Owner has a dog named Biscuit".length);
  assert.equal(shown.limitChars, MAX_BOT_CHARS);
  assert.equal(shown.maxEntryChars, MAX_ENTRY_CHARS, "the page learns the cap from the server");
  assert.deepEqual((await call(base, "GET", `/api/bots/${bot.id}/memories?q=biscuit`)).json.memories.map((m: { content: string }) => m.content), ["Owner has a dog named Biscuit"]);
  assert.deepEqual((await call(base, "GET", `/api/bots/${bot.id}/memories?q=${encodeURIComponent('" OR NEAR(')}`)).json.memories, [], "search syntax is only words");
  assert.equal((await call(base, "GET", `/api/bots/${bot.id}/memories?q=`)).json.memories.length, 1, "an empty search lists everything");

  const id = shown.memories[0].id;
  assert.equal((await call(base, "PATCH", `/api/memories/${id}`, { content: "x".repeat(MAX_ENTRY_CHARS + 1) })).status, 400, "the cap holds over HTTP too");
  const edited = await call(base, "PATCH", `/api/memories/${id}`, { content: "Owner has a dog named Biscuit and a cat named Pip" });
  assert.equal(edited.status, 200);
  assert.equal((await call(base, "PATCH", `/api/memories/${id}`, { content: "" })).status, 400);
  assert.equal((await call(base, "PATCH", `/api/memories/${id}`, { content: 5 })).status, 400);
  assert.equal((await call(base, "PATCH", `/api/memories/999`, { content: "x" })).status, 404);

  const second = (await call(base, "POST", `/api/bots/${bot.id}/conversations`, {})).json;
  assert.equal((await call(base, "POST", `/api/conversations/${second.id}/messages`, { content: "recall" })).status, 200);
  const recalled = s.chat.messages(LOCAL_OWNER, second.id).at(-1)!.content;
  assert.match(recalled, /cat named Pip/, "the edit is what the bot sees in a new chat");

  const off = (await call(base, "PATCH", `/api/conversations/${second.id}`, { memory: false })).json;
  assert.deepEqual(off, { id: second.id, memory: false });
  assert.equal((await call(base, "PATCH", `/api/conversations/${second.id}`, { memory: "no" })).status, 400);
  assert.equal((await call(base, "PATCH", `/api/conversations/00000000-0000-0000-0000-000000000000`, { memory: false })).status, 404);
  assert.equal(((await call(base, "GET", `/api/bots/${bot.id}/conversations`)).json as { id: string; memory: boolean }[]).find((c) => c.id === second.id)!.memory, false);
  await call(base, "POST", `/api/conversations/${second.id}/messages`, { content: "recall" });
  assert.ok(!stub.seen.at(-1)!.tools!.some((t) => t.function.name === "memory"), "memory off: the model is not even told the tool exists");

  assert.deepEqual((await call(base, "DELETE", `/api/memories/${id}`)).json, { removed: id });
  assert.equal((await call(base, "DELETE", `/api/memories/${id}`)).status, 404);
  assert.deepEqual((await call(base, "GET", `/api/bots/${bot.id}/memories`)).json.memories, []);
  assert.equal((await call(base, "GET", `/api/bots/00000000-0000-0000-0000-000000000000/memories`)).status, 404);
});
