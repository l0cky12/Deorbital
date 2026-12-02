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
import { createMemories, MAX_BOT_CHARS, MAX_ENTRY_CHARS, MemoryError } from "../src/memory/memory.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createUsageApi } from "../src/web/usage.ts";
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
  const chat = createChat(db, bots, providers, toolbox);
  return { db, vault, bots, mk, memories, toolbox, chat, providers };
}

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
  assert.deepEqual(memories.list(LOCAL_OWNER, a.id, { query: "%" }).map((m) => m.content), ["100% sure"], "a wildcard is not a wildcard");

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
  assert.deepEqual(setA.definitions.map((d) => d.name), ["memory"]);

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

test("nothing is loaded into the prompt: stored memories appear only if the bot asks", async () => {
  const { base, seen } = await stubOpenRouter(() => ({ role: "assistant", content: "ok" }));
  const { mk, memories, chat } = setup(["memory"], base);
  const bot = mk("A");
  memories.add(LOCAL_OWNER, bot.id, "The password is swordfish");
  const conv = chat.start(LOCAL_OWNER, bot.id);
  await chat.send(LOCAL_OWNER, conv.id, "hello");
  assert.doesNotMatch(JSON.stringify(seen[0]!.messages), /swordfish/);
  assert.deepEqual(seen[0]!.tools!.map((t) => t.function.name), ["memory"]);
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
  assert.deepEqual(stub.seen[0]!.tools!.map((t) => t.function.name), ["workspace_files", "memory"]);
  assert.deepEqual(stub.seen[1]!.tools!.map((t) => t.function.name), ["workspace_files"]);
  assert.deepEqual(chat.list(LOCAL_OWNER, bot.id).map((c) => [c.id, c.memory]).sort(), [[on.id, true], [off.id, false]].sort());

  chat.setMemory(LOCAL_OWNER, off.id, true);
  await chat.send(LOCAL_OWNER, off.id, "again");
  assert.deepEqual(stub.seen[2]!.tools!.map((t) => t.function.name), ["workspace_files", "memory"]);

  const memoryOnly = mk("B", ["memory"]);
  const solo = chat.start(LOCAL_OWNER, memoryOnly.id);
  chat.setMemory(LOCAL_OWNER, solo.id, false);
  await chat.send(LOCAL_OWNER, solo.id, "hi");
  assert.equal(stub.seen[3]!.tools, undefined, "a bot whose only tool is memory gets no tools at all");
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
      approvals: createApprovalsApi({ db: s.db, bots: s.bots, key: Buffer.alloc(32) }),
      memories: createMemoriesApi({ memories: s.memories, bots: s.bots }),
      usage: createUsageApi({ db: s.db, bots: s.bots }),
      search: createSearch(s.db),
      aboutMe: createAboutMe(s.db),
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

  const id = shown.memories[0].id;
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
  assert.equal(stub.seen.at(-1)!.tools, undefined, "memory off: the model is not even told the tool exists");

  assert.deepEqual((await call(base, "DELETE", `/api/memories/${id}`)).json, { removed: id });
  assert.equal((await call(base, "DELETE", `/api/memories/${id}`)).status, 404);
  assert.deepEqual((await call(base, "GET", `/api/bots/${bot.id}/memories`)).json.memories, []);
  assert.equal((await call(base, "GET", `/api/bots/00000000-0000-0000-0000-000000000000/memories`)).status, 404);
});
