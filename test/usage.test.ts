import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { ChatError, createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { claudeDriver } from "../src/providers/claude.ts";
import { openRouterDriver } from "../src/providers/openrouter.ts";
import { createProviders, type Providers } from "../src/providers/providers.ts";
import { spentBefore, withSpent, type Usage } from "../src/providers/types.ts";
import { createMemories } from "../src/memory/memory.ts";
import { listNotifications } from "../src/notifications/notifications.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { setCap, usageByBot } from "../src/usage/usage.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createSearch } from "../src/search/search.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { createUsageApi } from "../src/web/usage.ts";

const BOB = "bob" as OwnerId;

let tmp: string;
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-usage-"));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  rmSync(tmp, { recursive: true, force: true });
});

const cost = (costUsd: number | null): Usage => ({ inputTokens: 100, outputTokens: 20, costUsd });

/** Bots on a provider that answers "ok" and reports whatever `next.usage` says. */
function setup() {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const make = (name: string) => bots.create(LOCAL_OWNER, { name, instructions: "", selection: { providerId: claude.id, model: "sonnet" }, tools: [] });
  const runaway = make("Runaway");
  const steady = make("Steady");

  let runs = 0;
  const next: { usage: Usage | undefined } = { usage: cost(0.03) };
  const providers: Pick<Providers, "run"> = {
    async run() {
      runs++;
      return { text: "ok", usage: next.usage };
    },
  };
  const chat = createChat(db, bots, providers);
  const say = (bot = runaway) => chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, bot.id).id, "go");
  return { db, vault, bots, chat, runaway, steady, next, say, runs: () => runs };
}

const wire = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

test("OpenRouter: tokens and cost come from the reply, and a tool loop adds up every round", async () => {
  let n = 0;
  const fetchStub: typeof fetch = async () => {
    n++;
    return n === 1
      ? wire({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } })
      : wire({ choices: [{ message: { role: "assistant", content: "done" } }], usage: { prompt_tokens: 30, completion_tokens: 7, cost: 0.002 } });
  };
  const driver = openRouterDriver({ apiKey: "k", fetch: fetchStub });

  const plain = await openRouterDriver({ apiKey: "k", fetch: async () => wire({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 4, completion_tokens: 2, cost: 0.5 } }) }).run({ model: "m", prompt: "p" });
  assert.deepEqual(plain.usage, { inputTokens: 4, outputTokens: 2, costUsd: 0.5 });

  const looped = await driver.run({ model: "m", prompt: "p", tools: { definitions: [{ name: "t", description: "", parameters: {} }], call: async () => "result" } });
  assert.equal(looped.text, "done");
  assert.deepEqual(looped.usage, { inputTokens: 40, outputTokens: 12, costUsd: 0.003 });
});

test("OpenRouter: a streamed reply reports the usage its last event carries, and a reply without usage reports none", async () => {
  const sse = (events: unknown[]) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
  const streamed = await openRouterDriver({
    apiKey: "k",
    fetch: async () => sse([{ choices: [{ delta: { content: "he" } }] }, { choices: [{ delta: { content: "llo" } }] }, { choices: [], usage: { prompt_tokens: 9, completion_tokens: 3, cost: 0.25 } }]),
  }).run({ model: "m", prompt: "p", onText: () => {} });
  assert.equal(streamed.text, "hello");
  assert.deepEqual(streamed.usage, { inputTokens: 9, outputTokens: 3, costUsd: 0.25 });

  const silent = await openRouterDriver({ apiKey: "k", fetch: async () => wire({ choices: [{ message: { content: "hi" } }] }) }).run({ model: "m", prompt: "p" });
  assert.equal(silent.usage, undefined);
});

test("Claude CLI: the run's cost and tokens are read from its JSON result, cached input included", async () => {
  const script = join(tmp, "claude");
  const result = { result: "hi", is_error: false, total_cost_usd: 0.0421, usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 12 } };
  writeFileSync(script, `#!/usr/bin/env node\nrequire("node:fs").readFileSync(0);\nconsole.log(${JSON.stringify(JSON.stringify(result))});\n`);
  chmodSync(script, 0o755);
  const out = await claudeDriver(script).run({ model: "sonnet", prompt: "p" });
  assert.deepEqual(out.usage, { inputTokens: 153, outputTokens: 12, costUsd: 0.0421 });
});

test("each answered message is recorded, and the page's numbers split today from the last 7 days per bot", async () => {
  const { db, runaway, steady, say, next } = setup();
  await say();
  await say();
  next.usage = undefined;
  await say(steady);

  const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000 - 3_600_000).toISOString();
  const old = db.prepare("INSERT INTO usage (owner_id, bot_id, input_tokens, output_tokens, cost_usd, created_at) VALUES (?, ?, 10, 1, ?, ?)");
  old.run(LOCAL_OWNER, runaway.id, 1, day(3));
  old.run(LOCAL_OWNER, runaway.id, 100, day(30));

  const rows = usageByBot(db, LOCAL_OWNER);
  const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.deepEqual(byName.Runaway!.today, { runs: 2, inputTokens: 200, outputTokens: 40, costUsd: 0.06 });
  assert.equal(byName.Runaway!.week.runs, 3);
  assert.ok(Math.abs(byName.Runaway!.week.costUsd - 1.06) < 1e-9, "3 days ago counts in the week, 30 days ago does not");
  assert.deepEqual(byName.Steady!.today, { runs: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 });
  assert.equal(byName.Runaway!.capUsd, null);
  assert.deepEqual(usageByBot(db, BOB), [], "another owner sees none of it");
});

test("a chat tool run that fails or is stopped after two costed rounds still records what those rounds cost", async () => {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const or = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-or-v1-fake-test-key" });
  const bot = bots.create(LOCAL_OWNER, { name: "Tooly", instructions: "", selection: { providerId: or.id, model: "m" }, tools: [] });
  const toolbox = { forBot: () => ({ definitions: [{ name: "t", description: "", parameters: { type: "object" } }], call: async () => "ok" }) };
  const round = wire({
    choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "t", arguments: "{}" } }] } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.25 },
  });
  // Two costed tool rounds, then the third request either answers 500 or is stopped while it waits.
  let calls = 0;
  let third: (signal: AbortSignal) => Promise<Response> = async () => new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 });
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => (++calls % 3 === 0 ? third(init!.signal!) : round.clone());
  const chat = createChat(db, bots, createProviders(db, vault, { openRouter: { fetch } }), toolbox);
  const spent = () => usageByBot(db, LOCAL_OWNER).find((b) => b.botId === bot.id)!.today;

  await assert.rejects(chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, bot.id).id, "go"), /OpenRouter 500: boom/);
  assert.deepEqual(spent(), { runs: 1, inputTokens: 20, outputTokens: 10, costUsd: 0.5 }, "a failed run records its two rounds");

  const conv = chat.start(LOCAL_OWNER, bot.id);
  third = (signal) => {
    chat.stop(LOCAL_OWNER, conv.id);
    return Promise.reject(signal.reason);
  };
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "go"), (e) => e instanceof ChatError && e.code === "stopped");
  assert.deepEqual(spent(), { runs: 2, inputTokens: 40, outputTokens: 20, costUsd: 1 }, "a stopped run records its two rounds too");
});

test("a bot at its daily cap stops: the provider is not called, one alert is left, and a raised cap lets it run again", async () => {
  const { db, runaway, steady, say, runs } = setup();
  setCap(db, LOCAL_OWNER, runaway.id, 0.05);

  await say();
  await say();
  assert.equal(runs(), 2, "the run that crosses the cap finishes, since its cost is only known afterwards");

  const capped = (e: unknown) => e instanceof ChatError && e.code === "capped" && /Runaway reached its daily cap of \$0\.05 \(\$0\.06 spent today\)/.test(e.message);
  await assert.rejects(say(), capped);
  await assert.rejects(say(), capped);
  assert.equal(runs(), 2, "a capped bot is stopped, not retried");

  const alerts = listNotifications(db, { ownerId: LOCAL_OWNER }).filter((n) => n.kind === "cap_reached");
  assert.equal(alerts.length, 1, "repeat attempts the same day do not pile up alerts");
  assert.equal(alerts[0]!.botId, runaway.id);
  assert.match(alerts[0]!.text, /Runaway reached its daily cap of \$0\.05 \(\$0\.06 spent today\)/);

  await say(steady);
  assert.equal(runs(), 3, "another bot is unaffected");

  setCap(db, LOCAL_OWNER, runaway.id, 1);
  await say();
  assert.equal(runs(), 4);
  setCap(db, LOCAL_OWNER, runaway.id, null);
  assert.equal(usageByBot(db, LOCAL_OWNER)[0]!.capUsd, null);
});

test("spend from before today does not count against today's cap, and runs that report no cost never trip it", async () => {
  const { db, runaway, say, next, runs } = setup();
  const yesterday = new Date(Date.now() - 36 * 3_600_000).toISOString();
  db.prepare("INSERT INTO usage (owner_id, bot_id, cost_usd, created_at) VALUES (?, ?, 50, ?)").run(LOCAL_OWNER, runaway.id, yesterday);
  setCap(db, LOCAL_OWNER, runaway.id, 1);
  next.usage = undefined;
  await say();
  await say();
  assert.equal(runs(), 2);
  assert.throws(() => setCap(db, LOCAL_OWNER, runaway.id, 0), /more than zero/);
});

/** A tool-calling round, and a final answer, each reporting `costUsd` as what it cost. */
const toolRound = (costUsd: number) =>
  wire({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: costUsd } });
const answer = (content: string, costUsd: number) => wire({ choices: [{ message: { role: "assistant", content } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: costUsd } });

/** An OpenRouter bot with one tool, on the real providers and chat. `reply(key, n, init)` answers the n-th request (from 1) made with `key`. */
function openRouterChat(reply: (key: string, n: number, init: RequestInit) => Response | Promise<Response>) {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const primary = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-primary" });
  const bot = bots.create(LOCAL_OWNER, { name: "Looper", instructions: "", selection: { providerId: primary.id, model: "m" }, tools: [] });
  const counts = new Map<string, number>();
  const fetchStub: typeof fetch = async (_url, init = {}) => {
    const key = String((init.headers as Record<string, string>).Authorization).replace("Bearer ", "");
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return reply(key, n, init);
  };
  const providers = createProviders(db, vault, { openRouter: { fetch: fetchStub }, retry: { maxRetries: 0 } });
  const toolbox = { forBot: () => ({ definitions: [{ name: "t", description: "", parameters: {} }], call: async () => "result" }) };
  const chat = createChat(db, bots, providers, toolbox);
  const today = () => usageByBot(db, LOCAL_OWNER).find((u) => u.botId === bot.id)!.today;
  return { db, vault, providers, chat, bot, today };
}

test("a tool run that succeeds records its rounds once, as before", async () => {
  const s = openRouterChat((_key, n) => (n <= 2 ? toolRound(0.01) : answer("done", 0.03)));
  const reply = await s.chat.send(LOCAL_OWNER, s.chat.start(LOCAL_OWNER, s.bot.id).id, "go");
  assert.equal(reply.assistant.content, "done");
  const t = s.today();
  assert.equal(t.runs, 1);
  assert.ok(Math.abs(t.costUsd - 0.05) < 1e-9, `cost ${t.costUsd}`);
  assert.equal(t.inputTokens, 30);
});

test("a run its fallback answers counts what the exhausted provider spent first, and the fallback's cost", async () => {
  const s = openRouterChat((key, n) => (key === "sk-primary" ? (n === 1 ? toolRound(0.01) : new Response("{}", { status: 429 })) : answer("saved", 0.25)));
  const backup = s.vault.add(LOCAL_OWNER, { name: "or2", kind: "openrouter", apiKey: "sk-backup" });
  s.providers.setFallback(LOCAL_OWNER, { providerId: backup.id, model: "m2" });
  const reply = await s.chat.send(LOCAL_OWNER, s.chat.start(LOCAL_OWNER, s.bot.id).id, "go");
  assert.equal(reply.assistant.content, "saved");
  assert.deepEqual(s.today(), { runs: 1, inputTokens: 20, outputTokens: 10, costUsd: 0.26 });
});

test("an error one run marked with its spend is unmarked when a run that spent nothing throws it again", () => {
  const shared = new DOMException("stopped", "AbortError");
  withSpent(shared, cost(0.4));
  assert.deepEqual(spentBefore(shared), cost(0.4));
  withSpent(shared, undefined);
  assert.equal(spentBefore(shared), undefined, "the second run must not record the first run's spend");
});

test("over HTTP: the usage page and API show spend, the cap is set and validated, and a capped chat answers 402", async () => {
  const { db, vault, bots, chat, runaway, say } = setup();
  const unused = (): never => {
    throw new Error("not used");
  };
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    bots,
    chat,
    settings: createSettingsApi({ vault, bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } }),
    schedules: createSchedulesApi({ scheduler: createScheduler(db, createQueue(db), bots) }),
    approvals: createApprovalsApi({ db, bots, key: Buffer.alloc(32) }),
    usage: createUsageApi({ db, bots }),
    search: createSearch(db),
    memories: createMemoriesApi({ memories: createMemories(db), bots }),
    aboutMe: createAboutMe(db),
    assets: loadAssets(),
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : undefined };
  };

  const page = await call("GET", "/usage");
  assert.equal(page.status, 200);
  assert.match(page.text, /What your bots spent/);

  await say();
  const usage = await call("GET", "/api/usage");
  assert.equal(usage.status, 200);
  assert.deepEqual(usage.json.find((b: { name: string }) => b.name === "Runaway").today, { runs: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.03 });

  for (const bad of [{ capUsd: 0 }, { capUsd: -1 }, { capUsd: "5" }, { capUsd: 1e9 }, {}, "x"]) {
    assert.equal((await call("PUT", `/api/bots/${runaway.id}/cap`, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call("PUT", "/api/bots/00000000-0000-4000-8000-000000000000/cap", { capUsd: 1 })).status, 404);
  assert.deepEqual((await call("PUT", `/api/bots/${runaway.id}/cap`, { capUsd: 0.02 })).json, { botId: runaway.id, capUsd: 0.02 });

  const conv = await call("POST", `/api/bots/${runaway.id}/conversations`);
  const blocked = await call("POST", `/api/conversations/${conv.json.id}/messages`, { content: "again" });
  assert.equal(blocked.status, 402);
  assert.match(blocked.json.error, /reached its daily cap of \$0\.02/);

  assert.deepEqual((await call("PUT", `/api/bots/${runaway.id}/cap`, { capUsd: null })).json, { botId: runaway.id, capUsd: null });
});

/** Just enough of a DOM element for the usage page's script: append() returns undefined, like the real thing. */
class StubElement {
  tagName: string;
  children: (StubElement | string)[] = [];
  attributes = new Map<string, string>();
  colSpan?: number;
  #text = "";
  constructor(tag: string) {
    this.tagName = tag;
  }
  get textContent(): string {
    return this.#text;
  }
  set textContent(value: string) {
    this.#text = String(value);
  }
  append(...nodes: (StubElement | string)[]): undefined {
    this.children.push(...nodes);
    return undefined;
  }
  replaceChildren(...nodes: (StubElement | string)[]): void {
    this.children = nodes;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  addEventListener(_type: string, _listener: () => void): void {}
}

test("the usage page's empty state: with no bots it shows where to start, not an error", async () => {
  const { db, vault, bots, chat } = setupWithoutBots();
  const unused = (): never => {
    throw new Error("not used");
  };
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    bots,
    chat,
    settings: createSettingsApi({ vault, bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } }),
    schedules: createSchedulesApi({ scheduler: createScheduler(db, createQueue(db), bots) }),
    approvals: createApprovalsApi({ db, bots, key: Buffer.alloc(32) }),
    usage: createUsageApi({ db, bots }),
    search: createSearch(db),
    memories: createMemoriesApi({ memories: createMemories(db), bots }),
    aboutMe: createAboutMe(db),
    assets: loadAssets(),
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const page = await (await fetch(base + "/usage")).text();
  const script = /<script>([\s\S]*)<\/script>/.exec(page)![1];

  const rows = new StubElement("tbody");
  const status = new StubElement("p");
  const document = {
    createElement: (tag: string) => new StubElement(tag),
    getElementById: (id: string) => (id === "rows" ? rows : id === "status" ? status : null),
  };
  // The script's last statement is `load().catch(...)`, so running it returns the page's first load.
  const loaded = runInNewContext(script, { document, fetch: (path: string) => fetch(base + path) });
  assert.equal(typeof loaded?.then, "function", "the usage page script must end with its load() promise");
  await loaded;

  assert.equal(status.textContent, "", "the page must not surface an error on first paint");
  assert.equal(rows.children.length, 1);
  const tr = rows.children[0] as StubElement;
  assert.equal(tr.children.length, 1);
  const td = tr.children[0] as StubElement;
  assert.equal(td.textContent, "No bots yet. Create one on the chat page.");
  assert.equal(td.colSpan, 7);
});

function setupWithoutBots() {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const providers: Pick<Providers, "run"> = { async run() { throw new Error("not used"); } };
  const chat = createChat(db, bots, providers);
  return { db, vault, bots, chat };
}
