import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { ChatError, createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { claudeDriver } from "../src/providers/claude.ts";
import { openRouterDriver } from "../src/providers/openrouter.ts";
import { createProviders, type Providers } from "../src/providers/providers.ts";
import { spentBefore, withSpent, type Usage } from "../src/providers/types.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { recorded } from "./fixtures/recorded.ts";

const BOB = "bob" as OwnerId;

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-usage-"));
});
afterEach(() => {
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

  const next: { usage: Usage | undefined } = { usage: cost(0.03) };
  const providers: Pick<Providers, "run"> = {
    async run() {
      return { text: "ok", usage: next.usage };
    },
  };
  const chat = createChat(db, bots, providers);
  const say = (bot = runaway) => chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, bot.id).id, "go");
  return { db, runaway, steady, next, say };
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

test("Claude CLI: the run's cost and tokens are read from its result event, cached input included", async () => {
  const script = join(tmp, "claude");
  const result = { type: "result", result: "hi", is_error: false, total_cost_usd: 0.0421, usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 12 } };
  writeFileSync(script, `#!/usr/bin/env node\nrequire("node:fs").readFileSync(0);\nconsole.log(${JSON.stringify(JSON.stringify(result))});\n`);
  chmodSync(script, 0o755);
  const out = await claudeDriver(script).run({ model: "sonnet", prompt: "p" });
  assert.deepEqual(out.usage, { inputTokens: 153, outputTokens: 12, costUsd: 0.0421 });
});

test("each answered message is recorded per bot, and a run whose provider reported nothing still counts", async () => {
  const { db, runaway, steady, say, next } = setup();
  await say();
  await say();
  next.usage = undefined;
  await say(steady);

  assert.deepEqual(recorded(db, LOCAL_OWNER, runaway.id), { runs: 2, inputTokens: 200, outputTokens: 40, costUsd: 0.06 });
  assert.deepEqual(recorded(db, LOCAL_OWNER, steady.id), { runs: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 });
  assert.deepEqual(recorded(db, BOB, runaway.id), { runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }, "another owner has none of it");
});

test("a chat tool run that fails or is stopped after two costed rounds still records what those rounds cost", async () => {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const or = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-or-v1-fake-test-key" });
  const bot = bots.create(LOCAL_OWNER, { name: "Tooly", instructions: "", selection: { providerId: or.id, model: "m" }, tools: [] });
  const toolbox = { approverFor: () => undefined, forBot: () => ({ definitions: [{ name: "t", description: "", parameters: { type: "object" } }], call: async () => "ok" }) };
  const round = wire({
    choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "t", arguments: "{}" } }] } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.25 },
  });
  // Two costed tool rounds, then the third request either answers 500 or is stopped while it waits.
  let calls = 0;
  let third: (signal: AbortSignal) => Promise<Response> = async () => new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 });
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => (++calls % 3 === 0 ? third(init!.signal!) : round.clone());
  const chat = createChat(db, bots, createProviders(db, vault, { openRouter: { fetch } }), toolbox);
  const spent = () => recorded(db, LOCAL_OWNER, bot.id);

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
  const toolbox = { approverFor: () => undefined, forBot: () => ({ definitions: [{ name: "t", description: "", parameters: {} }], call: async () => "result" }) };
  const chat = createChat(db, bots, providers, toolbox);
  const today = () => recorded(db, LOCAL_OWNER, bot.id);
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
