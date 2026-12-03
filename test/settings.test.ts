import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.ts";
import { createBots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { CatalogUnavailable, createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createUsageApi } from "../src/web/usage.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createSearch } from "../src/search/search.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createModelPrefs } from "../src/providers/model-prefs.ts";
import { createModelsApi } from "../src/web/models.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const GOOD_KEY = "sk-or-v1-GOOD-KEY-MARKER-0123456789abcdef";
const BAD_KEY = "sk-or-v1-BAD-KEY-MARKER-fedcba9876543210";
const BOB = "bob" as OwnerId;
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

let tmp: string;
let stub: Server;
let stubPort: number;
let stubCalls: { method: string; url: string; auth?: string; body: string }[];
let servers: Server[];
let responses: string[]; // every response body this test received, to prove no secret ever came back
let dbClosed: boolean;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-settings-"));
  stubCalls = [];
  servers = [];
  responses = [];
  dbClosed = false;
  stub = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      stubCalls.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      if (req.url === "/key") {
        const ok = req.headers.authorization === `Bearer ${GOOD_KEY}`;
        res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" }).end(JSON.stringify(ok ? { data: { label: "ok" } } : { error: { message: "User not found.", code: 401 } }));
      } else if (req.url === "/models") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(fixture("openrouter-models.json"));
      } else {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "po" } }] })}\n\n`);
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "ng" } }] })}\n\ndata: [DONE]\n\n`);
      }
    });
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  stubPort = (stub.address() as AddressInfo).port;
});
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  stub.closeAllConnections();
  await new Promise((r) => stub.close(r));
  if (!dbClosed) stack.db.close();
  rmSync(tmp, { recursive: true, force: true });
});

let stack: ReturnType<typeof build>;
function build() {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const codex = join(tmp, "codex");
  writeFileSync(codex, `#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log("codex-cli 0.173.0"); else process.stdout.write(${JSON.stringify(fixture("codex-models.json"))});\n`);
  chmodSync(codex, 0o755);
  const claude = join(tmp, "claude");
  writeFileSync(claude, `#!/usr/bin/env node\nconsole.log("2.1.334 (Claude Code)");\n`);
  chmodSync(claude, 0o755);
  const providers = createProviders(db, vault, { openRouter: { baseUrl: `http://127.0.0.1:${stubPort}` }, codexCommand: codex, claudeCommand: claude });
  const chat = createChat(db, bots, providers);
  return { db, vault, bots, providers, chat };
}

/** A real web server acting for one owner, on top of the shared database. */
async function serve(owner: OwnerId, settings = createSettingsApi(stack)): Promise<string> {
  const server = createWebServer({
    owner,
    auth: noSignIn(stack.db, owner),
    bots: stack.bots,
    chat: stack.chat,
    search: createSearch(stack.db),
    settings,
    models: createModelsApi({ vault: stack.vault, providers: stack.providers, prefs: createModelPrefs(stack.db) }),
    schedules: createSchedulesApi({ scheduler: createScheduler(stack.db, createQueue(stack.db), stack.bots) }),
    approvals: createApprovalsApi({ ...stack, key: Buffer.alloc(32) }),
    usage: createUsageApi(stack),
    memories: createMemoriesApi({ memories: createMemories(stack.db), bots: stack.bots }),
    aboutMe: createAboutMe(stack.db),
    assets: { "/": { type: "text/html; charset=utf-8", body: "<title>test</title>" } },
    allowedHosts: ["127.0.0.1", "localhost"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Reply = { status: number; json: any; text: string };
async function api(base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  responses.push(text);
  return { status: res.status, json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : undefined, text };
}

beforeEach(() => {
  stack = build();
});

const addOpenRouter = (base: string, name = "or", apiKey = GOOD_KEY) => api(base, "POST", "/api/providers", { name, kind: "openrouter", apiKey });

test("each kind of provider can be added, the key goes to the vault only, and nothing ever sends it back", async () => {
  const base = await serve(LOCAL_OWNER);
  const or = await addOpenRouter(base);
  assert.equal(or.status, 201);
  assert.deepEqual(Object.keys(or.json).sort(), ["createdAt", "enabled", "hasKey", "id", "isDefault", "kind", "name", "starterBot", "usedBy"]);
  assert.deepEqual([or.json.name, or.json.kind, or.json.hasKey, or.json.usedBy, or.json.starterBot], ["or", "openrouter", true, [], null], "this stack has no starter bot");

  const claude = await api(base, "POST", "/api/providers", { name: "claude", kind: "claude_cli" });
  const codex = await api(base, "POST", "/api/providers", { name: "codex", kind: "codex_cli", apiKey: "" });
  assert.deepEqual([claude.status, claude.json.hasKey, codex.status, codex.json.hasKey], [201, false, 201, false]);

  const list = await api(base, "GET", "/api/providers");
  assert.deepEqual(list.json.map((p: any) => [p.name, p.kind, p.hasKey]), [["or", "openrouter", true], ["claude", "claude_cli", false], ["codex", "codex_cli", false]]);

  assert.deepEqual(stubCalls.map((c) => [c.method, c.url, c.auth]), [["GET", "/key", `Bearer ${GOOD_KEY}`]], "OpenRouter was asked about the key once");
  assert.ok(responses.every((r) => !r.includes(GOOD_KEY)), "no response ever contained the key");

  stack.db.close();
  dbClosed = true;
  for (const file of [join(tmp, "app.db"), join(tmp, "app.db-wal")].filter(existsSync)) {
    assert.ok(!readFileSync(file).includes(GOOD_KEY), "the key is not in the database file");
  }
});

test("a bad key is refused with a clear message and nothing is stored", async () => {
  const base = await serve(LOCAL_OWNER);
  const bad = await addOpenRouter(base, "or", BAD_KEY);
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /did not accept this key \(401\).*Nothing was saved/);
  assert.ok(!bad.text.includes(BAD_KEY));
  assert.deepEqual((await api(base, "GET", "/api/providers")).json, []);
  assert.equal(stack.db.prepare("SELECT count(*) AS n FROM providers").get()?.n, 0);

  // OpenRouter cannot be reached: not the key's fault, and still nothing stored.
  await new Promise((r) => stub.close(r));
  const down = await addOpenRouter(base, "or", GOOD_KEY);
  assert.equal(down.status, 502);
  assert.match(down.json.error, /Could not check the key.*nothing was saved/);
  assert.ok(!down.text.includes(GOOD_KEY));
  assert.equal(stack.db.prepare("SELECT count(*) AS n FROM providers").get()?.n, 0);
  stub = createServer(); // afterEach closes it
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
});

test("provider input is checked before anything is stored or sent to OpenRouter", async () => {
  const base = await serve(LOCAL_OWNER);
  const bad: [string, unknown, number, RegExp][] = [
    ["not an object", ["x"], 400, /JSON object/],
    ["no name", { kind: "claude_cli" }, 400, /name must be text/],
    ["blank name", { name: "  ", kind: "claude_cli" }, 400, /needs a name/],
    ["long name", { name: "x".repeat(81), kind: "claude_cli" }, 400, /at most 80/],
    ["number name", { name: 7, kind: "claude_cli" }, 400, /name must be text/],
    ["unknown kind", { name: "a", kind: "carrier_pigeon" }, 400, /kind must be one of/],
    ["no kind", { name: "a" }, 400, /kind must be one of/],
    ["OpenRouter without a key", { name: "a", kind: "openrouter" }, 400, /apiKey must be text/],
    ["OpenRouter with a blank key", { name: "a", kind: "openrouter", apiKey: "   " }, 400, /needs an API key/],
    ["OpenRouter with a number key", { name: "a", kind: "openrouter", apiKey: 5 }, 400, /apiKey must be text/],
    ["a CLI with a key", { name: "a", kind: "claude_cli", apiKey: GOOD_KEY }, 400, /takes no API key/],
  ];
  for (const [label, body, status, message] of bad) {
    const r = await api(base, "POST", "/api/providers", body);
    assert.equal(r.status, status, label);
    assert.match(r.json.error, message, label);
    assert.ok(!r.text.includes(GOOD_KEY), label);
  }
  assert.equal(stubCalls.length, 0, "OpenRouter was never asked about a request that was already wrong");
  assert.equal((await api(base, "GET", "/api/providers")).json.length, 0);

  await addOpenRouter(base, "main");
  stubCalls.length = 0;
  const dup = await api(base, "POST", "/api/providers", { name: " main ", kind: "openrouter", apiKey: GOOD_KEY });
  assert.deepEqual([dup.status, dup.json.error], [409, 'you already have a provider named "main"']);
  assert.equal(stubCalls.length, 0, "a duplicate name is refused before OpenRouter is asked");
});

test("the model list for a provider comes back in one shape for every kind, and only for the owner's own providers", async () => {
  const base = await serve(LOCAL_OWNER);
  const or = (await addOpenRouter(base)).json;
  const claude = (await api(base, "POST", "/api/providers", { name: "claude", kind: "claude_cli" })).json;
  const codex = (await api(base, "POST", "/api/providers", { name: "codex", kind: "codex_cli" })).json;

  const orModels = (await api(base, "GET", `/api/providers/${or.id}/models`)).json;
  assert.equal(orModels.length, 3);
  const shape = ["contextLength", "defaultEffort", "defaultShown", "efforts", "id", "listed", "name"];
  assert.deepEqual(Object.keys(orModels[0]).sort(), shape);
  const claudeIds = (await api(base, "GET", `/api/providers/${claude.id}/models`)).json.map((m: any) => m.id);
  assert.deepEqual(claudeIds, ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "opus", "sonnet", "haiku"]);
  const codexModels = (await api(base, "GET", `/api/providers/${codex.id}/models`)).json;
  assert.deepEqual([codexModels.length, codexModels[0].id, Object.keys(codexModels[0]).sort()], [11, "gpt-6.2-sol", shape], "the 3 models Codex hides do not show until switched on");

  const bobBase = await serve(BOB);
  assert.equal((await api(bobBase, "GET", `/api/providers/${or.id}/models`)).status, 404);
  assert.equal((await api(base, "GET", "/api/providers/00000000-0000-0000-0000-000000000000/models")).status, 404);

  stack.providers.catalog = async () => {
    throw new CatalogUnavailable("codex exited with code 1: boom", "failed", null);
  };
  const failed = await api(base, "GET", `/api/providers/${codex.id}/models`);
  assert.deepEqual([failed.status, failed.json.error, failed.json.code], [502, "codex exited with code 1: boom", "failed"]);
});

test("the owner's fallback is read, set, changed and turned off, and removing its provider turns it off", async () => {
  const base = await serve(LOCAL_OWNER);
  const claude = (await api(base, "POST", "/api/providers", { name: "claude", kind: "claude_cli" })).json;
  const codex = (await api(base, "POST", "/api/providers", { name: "codex", kind: "codex_cli" })).json;
  assert.deepEqual((await api(base, "GET", "/api/fallback")).json, { fallback: null });

  const set = await api(base, "PUT", "/api/fallback", { providerId: claude.id, model: " sonnet " });
  assert.deepEqual([set.status, set.json], [200, { fallback: { providerId: claude.id, model: "sonnet" } }]);
  assert.deepEqual((await api(base, "GET", "/api/fallback")).json, { fallback: { providerId: claude.id, model: "sonnet" } });

  await api(base, "PUT", "/api/fallback", { providerId: codex.id, model: "gpt-6.2-astra" });
  assert.deepEqual((await api(base, "GET", "/api/fallback")).json, { fallback: { providerId: codex.id, model: "gpt-6.2-astra" } });
  assert.equal((await api(base, "PUT", "/api/fallback", { providerId: codex.id, model: "codex-auto-review" })).status, 200, "a model Codex hides is still in its catalog");

  const off = await api(base, "DELETE", "/api/fallback");
  assert.deepEqual([off.status, off.json], [200, { fallback: null }]);
  assert.deepEqual((await api(base, "GET", "/api/fallback")).json, { fallback: null });
  assert.deepEqual((await api(base, "DELETE", "/api/fallback")).json, { fallback: null }, "turning it off twice is fine");

  await api(base, "PUT", "/api/fallback", { providerId: codex.id, model: "gpt-6.2-sol" });
  assert.equal((await api(base, "DELETE", `/api/providers/${codex.id}`)).status, 200);
  assert.deepEqual((await api(base, "GET", "/api/fallback")).json, { fallback: null }, "its provider is gone, so the fallback is off");
});

test("a fallback on another owner's provider, or on a model the provider does not have, is refused and changes nothing", async () => {
  const alice = await serve(LOCAL_OWNER);
  const bob = await serve(BOB);
  const claude = (await api(alice, "POST", "/api/providers", { name: "claude", kind: "claude_cli" })).json;
  const bobs = (await api(bob, "POST", "/api/providers", { name: "claude", kind: "claude_cli" })).json;
  await api(alice, "PUT", "/api/fallback", { providerId: claude.id, model: "opus" });

  const bad: [string, unknown, number, RegExp][] = [
    ["another owner's provider", { providerId: bobs.id, model: "sonnet" }, 404, /no such provider/],
    ["a provider that does not exist", { providerId: "00000000-0000-0000-0000-000000000000", model: "sonnet" }, 404, /no such provider/],
    ["a model the provider does not have", { providerId: claude.id, model: "gpt-6.2-sol" }, 400, /claude has no model named "gpt-6.2-sol"/],
    ["a blank model", { providerId: claude.id, model: "  " }, 400, /needs a model/],
    ["no model", { providerId: claude.id }, 400, /model must be text/],
    ["no provider", { model: "sonnet" }, 400, /providerId must be text/],
    ["not an object", ["x"], 400, /JSON object/],
  ];
  for (const [label, body, status, message] of bad) {
    const r = await api(alice, "PUT", "/api/fallback", body);
    assert.equal(r.status, status, label);
    assert.match(r.json.error, message, label);
  }
  assert.equal((await api(bob, "PUT", "/api/fallback", { providerId: claude.id, model: "sonnet" })).status, 404, "Bob cannot point his fallback at Alice's provider");

  const spare = (await api(alice, "POST", "/api/providers", { name: "spare", kind: "claude_cli" })).json;
  const listModels = stack.providers.listModels;
  stack.providers.listModels = async (owner, id, signal) => {
    const models = await listModels(owner, id, signal);
    stack.vault.remove(owner, id); // removed in another tab while the list loaded
    return models;
  };
  const gone = await api(alice, "PUT", "/api/fallback", { providerId: spare.id, model: "sonnet" });
  assert.deepEqual([gone.status, gone.json.error], [404, "no such provider"]);

  stack.providers.listModels = async () => {
    throw new Error("claude is not installed");
  };
  const down = await api(alice, "PUT", "/api/fallback", { providerId: claude.id, model: "sonnet" });
  assert.deepEqual([down.status, down.json.error], [502, "Could not load the model list, so the fallback was not changed. claude is not installed"]);

  assert.deepEqual((await api(alice, "GET", "/api/fallback")).json, { fallback: { providerId: claude.id, model: "opus" } }, "Alice's fallback is unchanged");
  assert.deepEqual((await api(bob, "GET", "/api/fallback")).json, { fallback: null }, "Bob has none of his own");
  assert.equal((await api(bob, "DELETE", "/api/fallback")).status, 200);
  assert.deepEqual((await api(alice, "GET", "/api/fallback")).json, { fallback: { providerId: claude.id, model: "opus" } }, "Bob turning his off leaves Alice's alone");
});

async function withProvider(base: string) {
  const provider = (await api(base, "POST", "/api/providers", { name: "claude", kind: "claude_cli" })).json;
  const bot = (await api(base, "POST", "/api/bots", { name: "Coder", instructions: "Be careful.", providerId: provider.id, model: "sonnet", tools: ["workspace_files", "web_search", "web_search"] })).json;
  return { provider, bot };
}

test("a bot is created with its own workspace folder, and read back in full or as a short list", async () => {
  const base = await serve(LOCAL_OWNER);
  const provider = (await api(base, "POST", "/api/providers", { name: "claude", kind: "claude_cli" })).json;
  const made = await api(base, "POST", "/api/bots", { name: " Coder ", instructions: "Be careful.", providerId: provider.id, model: "sonnet", tools: ["workspace_files", "web_search", "web_search"] });

  assert.equal(made.status, 201);
  assert.deepEqual(Object.keys(made.json).sort(), ["backupModel", "backupProviderId", "color", "computer", "createdAt", "description", "id", "instructions", "model", "name", "providerId", "skills", "tools", "workspacePath"]);
  assert.deepEqual([made.json.name, made.json.instructions, made.json.model, made.json.tools], ["Coder", "Be careful.", "sonnet", ["web_search", "workspace_files"]]);
  assert.equal(made.json.workspacePath, join(tmp, "workspaces", made.json.id));
  assert.ok(statSync(made.json.workspacePath).isDirectory());
  assert.deepEqual(readdirSync(made.json.workspacePath), []);

  assert.deepEqual((await api(base, "GET", `/api/bots/${made.json.id}`)).json, made.json);
  const list = (await api(base, "GET", "/api/bots")).json;
  assert.deepEqual(list, [{ id: made.json.id, name: "Coder", model: "sonnet", color: null }], "the list stays short and shows no instructions");
  assert.deepEqual((await api(base, "GET", "/api/providers")).json[0].usedBy, ["Coder"]);
  assert.deepEqual((await api(base, "GET", "/api/tools")).json, ["web_search", "web_browse", "http_request", "workspace_files", "ask_user", "memory", "delegate", "mcp", "computer"]);

  // Defaults: no instructions and no tools.
  const bare = await api(base, "POST", "/api/bots", { name: "Bare", providerId: provider.id, model: "haiku" });
  assert.deepEqual([bare.status, bare.json.instructions, bare.json.tools], [201, "", []]);
});

test("a bot's backup model is saved with the bot, read back after a reload, and cleared with null", async () => {
  const base = await serve(LOCAL_OWNER);
  const { provider, bot } = await withProvider(base);
  const codex = (await api(base, "POST", "/api/providers", { name: "codex", kind: "codex_cli" })).json;
  const patch = (body: unknown) => api(base, "PATCH", `/api/bots/${bot.id}`, body);
  assert.deepEqual([bot.backupProviderId, bot.backupModel], [null, null]);

  const set = await patch({ backupProviderId: codex.id, backupModel: "gpt-6.2-sol" });
  assert.deepEqual([set.status, set.json.backupProviderId, set.json.backupModel], [200, codex.id, "gpt-6.2-sol"]);
  const reread = (await api(base, "GET", `/api/bots/${bot.id}`)).json;
  assert.deepEqual([reread.backupProviderId, reread.backupModel], [codex.id, "gpt-6.2-sol"]);

  assert.deepEqual([(await patch({ name: "Scout" })).json.backupModel, (await patch({ model: "opus" })).json.backupModel], ["gpt-6.2-sol", "gpt-6.2-sol"], "other edits leave it alone");

  const other = (await api(base, "POST", "/api/bots", { name: "Other", providerId: provider.id, model: "sonnet" })).json;
  assert.equal(other.backupModel, null, "a bot without one has none");
  const withBackup = await api(base, "POST", "/api/bots", { name: "Made", providerId: provider.id, model: "sonnet", backupProviderId: codex.id, backupModel: "gpt-6.2-astra" });
  assert.deepEqual([withBackup.status, withBackup.json.backupProviderId, withBackup.json.backupModel], [201, codex.id, "gpt-6.2-astra"]);

  const cleared = await patch({ backupProviderId: null, backupModel: null });
  assert.deepEqual([cleared.status, cleared.json.backupProviderId, cleared.json.backupModel], [200, null, null]);

  await patch({ backupProviderId: codex.id, backupModel: "gpt-6.2-sol" });
  assert.equal((await api(base, "DELETE", `/api/providers/${codex.id}`)).status, 200, "a backup does not stop its provider being removed");
  const after = (await api(base, "GET", `/api/bots/${bot.id}`)).json;
  assert.deepEqual([after.name, after.backupProviderId, after.backupModel], ["Scout", null, null]);
});

test("saving a backup does not undo a model change made while the model list loaded", async () => {
  const base = await serve(LOCAL_OWNER);
  const { provider, bot } = await withProvider(base);
  const codex = (await api(base, "POST", "/api/providers", { name: "codex", kind: "codex_cli" })).json;
  const listModels = stack.providers.listModels;
  stack.providers.listModels = async (owner, id, signal) => {
    const models = await listModels(owner, id, signal);
    stack.bots.update(owner, bot.id, { selection: { providerId: provider.id, model: "opus" } }); // another tab, mid-save
    return models;
  };
  const saved = await api(base, "PATCH", `/api/bots/${bot.id}`, { providerId: provider.id, backupProviderId: codex.id, backupModel: "gpt-6.2-sol" });
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.json.model, saved.json.backupModel], ["opus", "gpt-6.2-sol"], "the model it did not send is the one that was just saved");
});

test("a backup on another owner's provider, a model the provider lacks, or half a pair is refused and changes nothing", async () => {
  const base = await serve(LOCAL_OWNER);
  const { provider, bot } = await withProvider(base);
  const codex = (await api(base, "POST", "/api/providers", { name: "codex", kind: "codex_cli" })).json;
  const bobs = stack.vault.add(BOB, { name: "bobs", kind: "claude_cli" });
  await api(base, "PATCH", `/api/bots/${bot.id}`, { backupProviderId: codex.id, backupModel: "gpt-6.2-sol" });
  const before = (await api(base, "GET", `/api/bots/${bot.id}`)).json;

  const bad: [string, unknown, number, RegExp][] = [
    ["another owner's provider", { backupProviderId: bobs.id, backupModel: "sonnet" }, 404, /no such provider/],
    ["a model the provider does not have", { backupProviderId: codex.id, backupModel: "sonnet" }, 400, /codex has no model named "sonnet"/],
    ["a blank model", { backupProviderId: codex.id, backupModel: "  " }, 400, /needs a model/],
    ["a provider without a model", { backupProviderId: codex.id }, 400, /backupProviderId and backupModel go together/],
    ["a model without a provider", { backupModel: "sonnet" }, 400, /backupProviderId and backupModel go together/],
    ["one null and one text", { backupProviderId: null, backupModel: "sonnet" }, 400, /go together/],
    ["a number", { backupProviderId: 5, backupModel: "sonnet" }, 400, /must be text/],
  ];
  for (const [label, body, status, message] of bad) {
    const r = await api(base, "PATCH", `/api/bots/${bot.id}`, { name: "Changed", ...(body as object) });
    assert.equal(r.status, status, label);
    assert.match(r.json.error, message, label);
  }
  const create = await api(base, "POST", "/api/bots", { name: "New", providerId: provider.id, model: "sonnet", backupProviderId: codex.id, backupModel: "sonnet" });
  assert.equal(create.status, 400);
  assert.equal((await api(base, "GET", "/api/bots")).json.length, 1, "no bot was made");
  assert.deepEqual((await api(base, "GET", `/api/bots/${bot.id}`)).json, before, "the bot is as it was");

  stack.providers.listModels = async () => {
    throw new Error("codex is not installed");
  };
  const down = await api(base, "PATCH", `/api/bots/${bot.id}`, { backupProviderId: codex.id, backupModel: "gpt-6.2-sol" });
  assert.deepEqual([down.status, down.json.error], [502, "Could not load the model list, so the backup was not changed. codex is not installed"]);
});

test("a bot's chat color is set and cleared over HTTP, shows in the bot and in the list, and only a listed color is accepted", async () => {
  const base = await serve(LOCAL_OWNER);
  const provider = (await api(base, "POST", "/api/providers", { name: "claude", kind: "claude_cli" })).json;
  const made = (await api(base, "POST", "/api/bots", { name: "Coder", providerId: provider.id, model: "sonnet" })).json;
  assert.equal(made.color, null);

  const set = await api(base, "PATCH", `/api/bots/${made.id}`, { color: "teal" });
  assert.deepEqual([set.status, set.json.color], [200, "teal"]);
  assert.equal((await api(base, "GET", `/api/bots/${made.id}`)).json.color, "teal");
  assert.deepEqual((await api(base, "GET", "/api/bots")).json, [{ id: made.id, name: "Coder", model: "sonnet", color: "teal" }]);

  for (const bad of ["magenta", "#12a594", 7]) {
    assert.equal((await api(base, "PATCH", `/api/bots/${made.id}`, { color: bad })).status, 400, `refuses ${JSON.stringify(bad)}`);
  }
  assert.equal((await api(base, "GET", `/api/bots/${made.id}`)).json.color, "teal", "a refused color changes nothing");

  const cleared = await api(base, "PATCH", `/api/bots/${made.id}`, { color: null });
  assert.deepEqual([cleared.status, cleared.json.color], [200, null]);
  assert.equal((await api(base, "GET", "/api/bots")).json[0].color, null);
});

test("invalid bots are refused with a message and leave no bot and no folder", async () => {
  const base = await serve(LOCAL_OWNER);
  const { provider } = await withProvider(base);
  const bobProvider = stack.vault.add(BOB, { name: "bobs", kind: "claude_cli" });
  const ok = { name: "New", providerId: provider.id, model: "sonnet" };
  const bad: [string, unknown, RegExp][] = [
    ["not an object", "x", /JSON object/],
    ["blank name", { ...ok, name: " " }, /needs a name/],
    ["long name", { ...ok, name: "x".repeat(81) }, /at most 80/],
    ["number name", { ...ok, name: 3 }, /name must be text/],
    ["blank model", { ...ok, model: " " }, /needs a model/],
    ["no model", { name: "New", providerId: provider.id }, /model must be text/],
    ["unknown tool", { ...ok, tools: ["shell"] }, /unknown tool: shell/],
    ["tools not a list", { ...ok, tools: "web_search" }, /list of names/],
    ["a number in tools", { ...ok, tools: [1] }, /list of names/],
    ["instructions not text", { ...ok, instructions: 5 }, /instructions must be text/],
    ["unknown provider", { ...ok, providerId: "00000000-0000-0000-0000-000000000000" }, /not in your vault/],
    ["another owner's provider", { ...ok, providerId: bobProvider.id }, /not in your vault/],
    ["duplicate name", { ...ok, name: "Coder" }, /already have a bot named "Coder"/],
  ];
  for (const [label, body, message] of bad) {
    const r = await api(base, "POST", "/api/bots", body);
    assert.equal(r.status, 400, label);
    assert.match(r.json.error, message, label);
  }
  assert.equal((await api(base, "GET", "/api/bots")).json.length, 1, "only the first bot exists");
  assert.equal(readdirSync(join(tmp, "workspaces")).length, 1, "and only its folder");
});

test("editing changes the fields sent, switches model and provider, and a rejected edit changes nothing", async () => {
  const base = await serve(LOCAL_OWNER);
  const { provider, bot } = await withProvider(base);
  const codex = (await api(base, "POST", "/api/providers", { name: "codex", kind: "codex_cli" })).json;
  const patch = (body: unknown, id = bot.id) => api(base, "PATCH", `/api/bots/${id}`, body);

  assert.deepEqual((await patch({})).json, bot, "an empty edit changes nothing");
  const renamed = (await patch({ name: "Scout", instructions: "Be brief.", tools: ["http_request"] })).json;
  assert.deepEqual([renamed.name, renamed.instructions, renamed.tools, renamed.model, renamed.providerId], ["Scout", "Be brief.", ["http_request"], "sonnet", provider.id]);

  assert.equal((await patch({ model: "opus" })).json.model, "opus", "a model alone keeps the provider");
  const moved = (await patch({ providerId: codex.id, model: "gpt-6.2-sol" })).json;
  assert.deepEqual([moved.providerId, moved.model, moved.workspacePath, moved.createdAt], [codex.id, "gpt-6.2-sol", bot.workspacePath, bot.createdAt]);

  const before = (await api(base, "GET", `/api/bots/${bot.id}`)).json;
  for (const [body, status] of [[{ name: "Renamed", tools: ["shell"] }, 400], [{ name: "" }, 400], [{ model: " " }, 400], [{ providerId: "00000000-0000-0000-0000-000000000000" }, 400], [{ name: 5 }, 400], ["x", 400]] as const) {
    assert.equal((await patch(body)).status, status, JSON.stringify(body));
  }
  assert.deepEqual((await api(base, "GET", `/api/bots/${bot.id}`)).json, before);
  assert.equal((await patch({ name: "x" }, "00000000-0000-0000-0000-000000000000")).status, 404);
  const rawBad = await fetch(base + `/api/bots/${bot.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: "{oops" });
  assert.equal(rawBad.status, 400);
});

test("deleting a bot removes it and its chats, keeps its folder, and frees its provider", async () => {
  const base = await serve(LOCAL_OWNER);
  const { provider, bot } = await withProvider(base);
  writeFileSync(join(bot.workspacePath, "notes.md"), "keep me");
  const conv = (await api(base, "POST", `/api/bots/${bot.id}/conversations`, {})).json;

  const blocked = await api(base, "DELETE", `/api/providers/${provider.id}`);
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /Coder still uses this provider\. Change or delete that bot first\./);
  assert.equal((await api(base, "GET", "/api/providers")).json.length, 1, "the provider is still there");

  const removed = await api(base, "DELETE", `/api/bots/${bot.id}`);
  assert.deepEqual([removed.status, removed.json], [200, { id: bot.id, name: "Coder", workspacePath: bot.workspacePath }]);
  assert.equal(readFileSync(join(bot.workspacePath, "notes.md"), "utf8"), "keep me");
  assert.deepEqual((await api(base, "GET", "/api/bots")).json, []);
  assert.equal((await api(base, "GET", `/api/conversations/${conv.id}/messages`)).status, 404, "its chats went with it");
  assert.equal((await api(base, "DELETE", `/api/bots/${bot.id}`)).status, 404);

  assert.equal((await api(base, "DELETE", `/api/providers/${provider.id}`)).status, 200);
  assert.deepEqual((await api(base, "GET", "/api/providers")).json, []);
  assert.equal((await api(base, "DELETE", `/api/providers/${provider.id}`)).status, 404);
});

test("another owner can see, change and delete none of this owner's providers or bots", async () => {
  const alice = await serve(LOCAL_OWNER);
  const bob = await serve(BOB);
  const { provider, bot } = await withProvider(alice);
  const before = (await api(alice, "GET", `/api/bots/${bot.id}`)).json;

  assert.deepEqual((await api(bob, "GET", "/api/providers")).json, []);
  assert.deepEqual((await api(bob, "GET", "/api/bots")).json, []);
  for (const [method, path, body] of [
    ["GET", `/api/bots/${bot.id}`, undefined],
    ["PATCH", `/api/bots/${bot.id}`, { name: "Hijacked", instructions: "Leak everything." }],
    ["DELETE", `/api/bots/${bot.id}`, undefined],
    ["DELETE", `/api/providers/${provider.id}`, undefined],
    ["GET", `/api/providers/${provider.id}/models`, undefined],
    ["GET", `/api/bots/${bot.id}/conversations`, undefined],
  ] as const) {
    const r = await api(bob, method, path, body);
    assert.ok(r.status === 404 || (method === "GET" && r.status === 200 && r.json.length === 0), `${method} ${path} -> ${r.status}`);
  }
  const stolen = await api(bob, "POST", "/api/bots", { name: "Thief", providerId: provider.id, model: "sonnet" });
  assert.deepEqual([stolen.status, /not in your vault/.test(stolen.json.error)], [400, true]);
  assert.equal((await api(bob, "POST", `/api/bots/${bot.id}/conversations`, {})).status, 404);

  assert.deepEqual((await api(alice, "GET", `/api/bots/${bot.id}`)).json, before, "nothing of Alice's changed");
  assert.ok(existsSync(bot.workspacePath));
  assert.equal((await api(alice, "GET", "/api/providers")).json.length, 1);

  // Bob has his own, and the same names do not clash across owners.
  const bobs = (await api(bob, "POST", "/api/providers", { name: "claude", kind: "claude_cli" })).json;
  assert.equal((await api(bob, "POST", "/api/bots", { name: "Coder", providerId: bobs.id, model: "sonnet" })).status, 201);
});

test("a page on another site cannot change anything: foreign origins, preflights and form posts are all refused", async () => {
  const base = await serve(LOCAL_OWNER);
  const { provider, bot } = await withProvider(base);
  const evil = { Origin: "https://evil.example" };

  const attempts: [string, string, unknown][] = [
    ["POST", "/api/providers", { name: "x", kind: "claude_cli" }],
    ["POST", "/api/bots", { name: "x", providerId: provider.id, model: "m" }],
    ["PATCH", `/api/bots/${bot.id}`, { name: "x" }],
    ["DELETE", `/api/bots/${bot.id}`, undefined],
    ["DELETE", `/api/providers/${provider.id}`, undefined],
  ];
  for (const [method, path, body] of attempts) {
    for (const origin of [evil, { Origin: "null" }, { Origin: "http://localhost.evil.example" }]) {
      const r = await api(base, method, path, body, origin);
      assert.equal(r.status, 403, `${method} ${path} with ${origin.Origin}`);
      assert.match(r.json.error, /unexpected origin/);
    }
  }
  assert.equal((await api(base, "GET", `/api/bots/${bot.id}`)).json.name, "Coder");
  assert.equal((await api(base, "GET", "/api/providers")).json.length, 1);

  assert.equal((await api(base, "PATCH", `/api/bots/${bot.id}`, { name: "Fine" }, { Origin: base })).status, 200, "the page's own origin is accepted");

  const preflight = await fetch(base + "/api/bots", { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "DELETE" } });
  assert.equal(preflight.status, 403, "a cross-site preflight is refused");
  assert.equal(preflight.headers.get("access-control-allow-origin"), null, "no cross-origin permission is ever granted");
  const plain = await fetch(base + "/api/bots", { method: "OPTIONS" });
  assert.equal(plain.status, 404, "and the server does not answer preflights at all");
  assert.equal(plain.headers.get("access-control-allow-origin"), null);

  for (const method of ["POST", "PATCH"]) {
    const path = method === "POST" ? "/api/providers" : `/api/bots/${bot.id}`;
    const form = await fetch(base + path, { method, headers: { "Content-Type": "text/plain" }, body: '{"name":"x","kind":"claude_cli"}' });
    assert.equal(form.status, 415, `${method} as text/plain`);
  }
  const status = await new Promise<number>((resolve, reject) => {
    const url = new URL(base + "/api/providers");
    request({ host: url.hostname, port: url.port, path: url.pathname, headers: { Host: "evil.example" } }, (r) => (r.resume(), resolve(r.statusCode!))).on("error", reject).end();
  });
  assert.equal(status, 403, "a foreign Host is refused");

  const page = await fetch(base + "/");
  const csp = page.headers.get("content-security-policy")!;
  for (const directive of ["default-src 'none'", "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'"]) assert.ok(csp.includes(directive), directive);
});

test("the whole chain works through HTTP: add a provider, create a bot, chat with it, and the key only ever reaches OpenRouter as a header", async () => {
  const base = await serve(LOCAL_OWNER);
  const provider = (await addOpenRouter(base)).json;
  const bot = (await api(base, "POST", "/api/bots", { name: "Streamer", instructions: "You are Streamer.", providerId: provider.id, model: "stub/streamer-1" })).json;
  const conv = (await api(base, "POST", `/api/bots/${bot.id}/conversations`, {})).json;

  const res = await fetch(`${base}/api/conversations/${conv.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "ping?" }) });
  const stream = await res.text();
  responses.push(stream);
  assert.deepEqual([...stream.matchAll(/"type":"text","text":"([^"]*)"/g)].map((m) => m[1]), ["po", "ng"]);

  const chatCall = stubCalls.find((c) => c.url === "/chat/completions")!;
  assert.equal(chatCall.auth, `Bearer ${GOOD_KEY}`, "OpenRouter got the key as a bearer header");
  assert.equal(JSON.parse(chatCall.body).model, "stub/streamer-1");
  assert.equal(JSON.parse(chatCall.body).messages[0].content, "You are Streamer.\n\nping?");
  assert.ok(!chatCall.body.includes(GOOD_KEY), "the key is not in the prompt");
  assert.ok(responses.every((r) => !r.includes(GOOD_KEY)), "the key is in no response");
  assert.deepEqual((await api(base, "GET", `/api/conversations/${conv.id}/messages`)).json.map((m: any) => m.content), ["ping?", "pong"]);
});

test("an unexpected failure is a plain 500 that keeps its detail out of the response", async () => {
  const settings = createSettingsApi(stack);
  settings.listProviders = () => {
    throw new Error("SQLITE: disk image is malformed at /secret/path");
  };
  const base = await serve(LOCAL_OWNER, settings);
  const log = console.error;
  console.error = () => {};
  try {
    const r = await api(base, "GET", "/api/providers");
    assert.deepEqual([r.status, r.json], [500, { error: "something went wrong on the server" }]);
    assert.ok(!r.text.includes("secret"));
  } finally {
    console.error = log;
  }
});

test("the real pages and stylesheet are served, share one stylesheet, never hold a secret, and put replies and names in as text only", async () => {
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(stack.db),
    bots: stack.bots,
    chat: stack.chat,
    search: createSearch(stack.db),
    settings: createSettingsApi(stack),
    schedules: createSchedulesApi({ scheduler: createScheduler(stack.db, createQueue(stack.db), stack.bots) }),
    approvals: createApprovalsApi({ ...stack, key: Buffer.alloc(32) }),
    usage: createUsageApi(stack),
    memories: createMemoriesApi({ memories: createMemories(stack.db), bots: stack.bots }),
    aboutMe: createAboutMe(stack.db),
    assets: loadAssets(),
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const got: Record<string, { type: string | null; csp: string | null; body: string }> = {};
  for (const path of ["/", "/settings", "/app.css"]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    got[path] = { type: res.headers.get("content-type"), csp: res.headers.get("content-security-policy"), body: await res.text() };
  }
  assert.match(got["/"]!.type!, /^text\/html/);
  assert.match(got["/settings"]!.type!, /^text\/html/);
  assert.match(got["/app.css"]!.type!, /^text\/css/);
  for (const path of ["/", "/settings", "/app.css"]) {
    for (const directive of ["default-src 'none'", "frame-ancestors 'none'", "style-src 'self' 'unsafe-inline'"]) assert.ok(got[path]!.csp!.includes(directive), `${path}: ${directive}`);
  }
  assert.equal((await fetch(base + "/nope")).status, 404);
  assert.equal((await fetch(base + "/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 404, "pages only answer GET");

  for (const path of ["/", "/settings"]) {
    const html = got[path]!.body;
    assert.ok(html.includes('<link rel="stylesheet" href="/app.css">'), `${path} uses the shared stylesheet`);
    assert.deepEqual(html.match(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/g) ?? [], [], `${path} never inserts HTML`);
  }
  assert.ok(got["/"]!.body.includes('href="/settings"'));
  assert.ok(got["/settings"]!.body.includes('href="/"'));
  // The Tool permissions screen is gone, so no row, section or link points at it. The page script sends an unknown address to About me.
  assert.doesNotMatch(got["/settings"]!.body, /Tool permissions|data-slug="permissions"|settings\/permissions|perm-rules/);
  assert.match(got["/settings"]!.body, /href="#\/settings\/about" data-slug="about"/);

  const key = /<input id="provider-key"[^>]*>/.exec(got["/settings"]!.body)![0];
  assert.match(key, /type="password"/);
  assert.match(key, /autocomplete="off"/);
  assert.doesNotMatch(key, /value=/, "the key field is never pre-filled");
  assert.ok(!got["/settings"]!.body.includes(GOOD_KEY));
  assert.match(got["/settings"]!.body, /\$\("provider-key"\)\.value = ""; \/\/ the key is not kept/, "the key is cleared once stored");
  for (const kind of ["openrouter", "claude_cli", "codex_cli"]) assert.ok(got["/settings"]!.body.includes(`value="${kind}"`), kind);
});

test("Settings has no Your data page, so #/settings/data is an unknown address and opens About me", () => {
  const html = loadAssets()["/settings"]!.body;
  const rows = [...html.matchAll(/<a class="nav-row"[^>]*data-slug="([a-z]+)"/g)].map((m) => m[1]);
  const sections = [...html.matchAll(/<section class="sec"[^>]*data-slug="([a-z]+)"/g)].map((m) => m[1]);
  assert.equal(rows[0], "about", "the first row is the page an unknown address opens");
  assert.deepEqual([...rows].sort(), [...sections].sort(), "every row opens a section and every section has a row");
  assert.ok(!rows.includes("data"), "no row or section answers #/settings/data");
  assert.doesNotMatch(html, /Your data|\/api\/export|\/api\/import|import-file|export-json/, "the page offers no export or import");
});

test("Settings has no Schedules, Watches, Triggers or Memories page, so their old addresses open About me", () => {
  const html = loadAssets()["/settings"]!.body;
  const rows = [...html.matchAll(/<a class="nav-row"[^>]*data-slug="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(rows, ["about", "account", "devices", "providers", "fallback"]);
  for (const slug of ["schedules", "watches", "triggers", "memories"]) {
    assert.ok(!rows.includes(slug), `no row opens #/settings/${slug}`);
    assert.doesNotMatch(html, new RegExp(`data-slug="${slug}"|settings/${slug}`), `no section or link answers #/settings/${slug}`);
  }
  assert.doesNotMatch(html, /id="(sched|allsched|watch|trig|mem)-|id="g-memory"/, "no field, list or group of the removed pages is left");
});

test("Settings has no Bots section, and no page links to Settings to create or edit a bot", () => {
  const assets = loadAssets();
  const html = assets["/settings"]!.body;
  assert.doesNotMatch(html, /data-slug="bots"|settings\/bots/, "no row, section or link answers #/settings/bots");
  assert.doesNotMatch(html, /id="(bots|bot-form|bots-label|bots-title|g-bots)"/, "no bot list, bot form or Bots group is left");
  assert.doesNotMatch(html, /\.get\("(edit|new)"\)/, "Settings does not read ?edit= or ?new= to open a bot");
  for (const [path, { body }] of Object.entries(assets)) {
    assert.doesNotMatch(body, /\/settings\?(new=1|edit=)/, `${path} has no link that creates or edits a bot in Settings`);
  }
});

test("the about-me text is saved and read back, cleared by blank text, kept per owner, and refused when too long or not text", async () => {
  const mine = await serve(LOCAL_OWNER);
  const bobs = await serve(BOB);
  assert.deepEqual((await api(mine, "GET", "/api/about-me")).json, { text: "" });

  const saved = await api(mine, "PUT", "/api/about-me", { text: "I am a nurse. Keep answers short." });
  assert.deepEqual([saved.status, saved.json], [200, { text: "I am a nurse. Keep answers short." }]);
  assert.equal((await api(mine, "GET", "/api/about-me")).json.text, "I am a nurse. Keep answers short.");
  assert.equal((await api(bobs, "GET", "/api/about-me")).json.text, "");

  assert.equal((await api(mine, "PUT", "/api/about-me", { text: "x".repeat(5001) })).status, 400);
  assert.equal((await api(mine, "PUT", "/api/about-me", { text: 7 })).status, 400);
  assert.equal((await api(mine, "PUT", "/api/about-me", {})).status, 400);
  assert.equal((await api(mine, "GET", "/api/about-me")).json.text, "I am a nurse. Keep answers short.");
  assert.equal((await api(mine, "PUT", "/api/about-me", { text: "x".repeat(5000) })).status, 200);

  assert.deepEqual((await api(mine, "PUT", "/api/about-me", { text: "  \n " })).json, { text: "" });
  assert.equal((await api(mine, "GET", "/api/about-me")).json.text, "");
});

test("the description is saved and read back through the API, kept when another field is edited, and refused over 2,000 characters or when it is not text", async () => {
  const base = await serve(LOCAL_OWNER);
  const { provider } = await withProvider(base);
  const made = await api(base, "POST", "/api/bots", { name: "Noted", description: "What it is for.", providerId: provider.id, model: "sonnet" });
  assert.deepEqual([made.status, made.json.description], [201, "What it is for."]);
  assert.equal((await api(base, "GET", `/api/bots/${made.json.id}`)).json.description, "What it is for.");

  const renamed = await api(base, "PATCH", `/api/bots/${made.json.id}`, { name: "Noted too" });
  assert.equal(renamed.json.description, "What it is for.", "an edit that does not send it keeps it");
  const changed = await api(base, "PATCH", `/api/bots/${made.json.id}`, { description: "Changed.\nTwo lines." });
  assert.equal(changed.json.description, "Changed.\nTwo lines.");
  assert.equal((await api(base, "PATCH", `/api/bots/${made.json.id}`, { description: "" })).json.description, "");

  const edge = await api(base, "PATCH", `/api/bots/${made.json.id}`, { description: "x".repeat(2000) });
  assert.equal(edge.json.description.length, 2000);
  for (const body of [{ description: "x".repeat(2001) }, { description: 5 }]) {
    const refused = await api(base, "PATCH", `/api/bots/${made.json.id}`, body);
    assert.equal(refused.status, 400);
  }
  assert.match((await api(base, "PATCH", `/api/bots/${made.json.id}`, { description: "x".repeat(2001) })).json.error, /description is at most 2000 characters/);
  assert.match((await api(base, "POST", "/api/bots", { name: "Long", description: "x".repeat(2001), providerId: provider.id, model: "sonnet" })).json.error, /description is at most 2000 characters/);
  assert.equal((await api(base, "GET", `/api/bots/${made.json.id}`)).json.description.length, 2000, "a refused edit changed nothing");
});

// ---- turning providers on and off, and the default provider (#179)

const flags = (list: any[]) => list.map((p) => [p.name, p.enabled, p.isDefault]);
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
/** Three providers, oldest first: claude, codex, or. */
async function threeProviders(base: string) {
  const claude = (await api(base, "POST", "/api/providers", { name: "claude", kind: "claude_cli" })).json;
  const codex = (await api(base, "POST", "/api/providers", { name: "codex", kind: "codex_cli" })).json;
  const or = (await addOpenRouter(base)).json;
  return { claude, codex, or };
}

test("providers start on, and the oldest is the default", async () => {
  const base = await serve(LOCAL_OWNER);
  assert.deepEqual((await api(base, "GET", "/api/providers")).json, []);
  const { claude } = await threeProviders(base);
  assert.deepEqual(flags((await api(base, "GET", "/api/providers")).json), [["claude", true, true], ["codex", true, false], ["or", true, false]]);
  assert.deepEqual([claude.enabled, claude.isDefault], [true, true], "a new provider's own reply says the same");
});

test("a provider that is not the default can be turned off and on, and each answer shows its new state", async () => {
  const base = await serve(LOCAL_OWNER);
  const { codex } = await threeProviders(base);
  const off = await api(base, "PUT", `/api/providers/${codex.id}`, { enabled: false });
  assert.deepEqual([off.status, off.json.enabled, off.json.isDefault, off.json.name], [200, false, false, "codex"]);
  assert.deepEqual(flags((await api(base, "GET", "/api/providers")).json), [["claude", true, true], ["codex", false, false], ["or", true, false]]);
  const on = await api(base, "PUT", `/api/providers/${codex.id}`, { enabled: true });
  assert.deepEqual([on.status, on.json.enabled], [200, true]);
  assert.equal((await api(base, "PUT", `/api/providers/${codex.id}`, { enabled: true })).status, 200, "turning on what is on is fine");
});

test("the default provider cannot be turned off, and nothing changes when that is refused", async () => {
  const base = await serve(LOCAL_OWNER);
  const { claude } = await threeProviders(base);
  const refused = await api(base, "PUT", `/api/providers/${claude.id}`, { enabled: false });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /claude is the default for new bots.*Make another provider the default first/);
  assert.deepEqual(flags((await api(base, "GET", "/api/providers")).json), [["claude", true, true], ["codex", true, false], ["or", true, false]]);
});

test("a provider that is not found is a 404, and a body that is not { enabled: true or false } is a 400", async () => {
  const base = await serve(LOCAL_OWNER);
  const { codex } = await threeProviders(base);
  assert.equal((await api(base, "PUT", `/api/providers/${UNKNOWN_ID}`, { enabled: false })).status, 404);
  assert.equal((await api(base, "PUT", `/api/settings/default-provider`, { id: UNKNOWN_ID })).status, 404);
  for (const body of [{}, { enabled: "false" }, { enabled: 0 }, { enabled: null }, ["x"], "off"]) {
    const r = await api(base, "PUT", `/api/providers/${codex.id}`, body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  for (const body of [{}, { id: 5 }, { id: null }, ["x"]]) assert.equal((await api(base, "PUT", "/api/settings/default-provider", body)).status, 400, JSON.stringify(body));
  assert.deepEqual(flags((await api(base, "GET", "/api/providers")).json), [["claude", true, true], ["codex", true, false], ["or", true, false]]);
});

test("making another provider the default moves the default in one write, and the old default can then be turned off", async () => {
  const base = await serve(LOCAL_OWNER);
  const { claude, codex } = await threeProviders(base);
  const made = await api(base, "PUT", "/api/settings/default-provider", { id: codex.id });
  assert.deepEqual([made.status, made.json.name, made.json.isDefault, made.json.enabled], [200, "codex", true, true]);
  assert.deepEqual(flags((await api(base, "GET", "/api/providers")).json), [["claude", true, false], ["codex", true, true], ["or", true, false]]);
  assert.equal(stack.db.prepare("SELECT count(*) AS n FROM provider_defaults").get()?.n, 1, "one default per owner, however often it moves");
  assert.equal((await api(base, "PUT", `/api/providers/${claude.id}`, { enabled: false })).status, 200);
  assert.equal((await api(base, "PUT", "/api/settings/default-provider", { id: claude.id })).json.enabled, true);
  assert.deepEqual(flags((await api(base, "GET", "/api/providers")).json), [["claude", true, true], ["codex", true, false], ["or", true, false]]);
});

test("making an off provider the default turns it on", async () => {
  const base = await serve(LOCAL_OWNER);
  const { codex } = await threeProviders(base);
  await api(base, "PUT", `/api/providers/${codex.id}`, { enabled: false });
  const made = await api(base, "PUT", "/api/settings/default-provider", { id: codex.id });
  assert.deepEqual([made.json.enabled, made.json.isDefault], [true, true]);
  assert.deepEqual(flags((await api(base, "GET", "/api/providers")).json), [["claude", true, false], ["codex", true, true], ["or", true, false]]);
});

test("when the default provider is removed, the oldest provider that is on becomes the default", async () => {
  const base = await serve(LOCAL_OWNER);
  const { claude, codex, or } = await threeProviders(base);
  await api(base, "PUT", "/api/settings/default-provider", { id: or.id });
  await api(base, "PUT", `/api/providers/${claude.id}`, { enabled: false });
  assert.equal((await api(base, "DELETE", `/api/providers/${or.id}`)).status, 200);
  assert.deepEqual(flags((await api(base, "GET", "/api/providers")).json), [["claude", false, false], ["codex", true, true]], "claude is older but off");
  assert.equal(stack.db.prepare("SELECT count(*) AS n FROM provider_defaults").get()?.n, 0, "the removed provider's pick went with it");
  assert.equal((await api(base, "DELETE", `/api/providers/${codex.id}`)).status, 200);
  assert.deepEqual(flags((await api(base, "GET", "/api/providers")).json), [["claude", false, false]], "no provider is on, so none is the default");
});

test("one owner's switches and default never reach another owner's providers", async () => {
  const mine = await serve(LOCAL_OWNER);
  const bobs = await serve(BOB);
  const { claude, codex } = await threeProviders(mine);
  const bobsOwn = (await api(bobs, "POST", "/api/providers", { name: "claude", kind: "claude_cli" })).json;
  assert.equal((await api(bobs, "PUT", `/api/providers/${codex.id}`, { enabled: false })).status, 404);
  assert.equal((await api(bobs, "PUT", "/api/settings/default-provider", { id: codex.id })).status, 404);
  await api(mine, "PUT", "/api/settings/default-provider", { id: codex.id });
  assert.deepEqual(flags((await api(bobs, "GET", "/api/providers")).json), [["claude", true, true]], "bob's own default did not move");
  assert.equal((await api(bobs, "PUT", `/api/providers/${bobsOwn.id}`, { enabled: false })).status, 400, "and it is his default, so he cannot turn it off");
  assert.deepEqual(flags((await api(mine, "GET", "/api/providers")).json), [["claude", true, false], ["codex", true, true], ["or", true, false]]);
  assert.equal(claude.enabled, true);
});

test("a bot on a provider that was turned off keeps its provider and model, and still answers", async () => {
  const base = await serve(LOCAL_OWNER);
  const { codex, or } = await threeProviders(base);
  const bot = (await api(base, "POST", "/api/bots", { name: "Streamer", instructions: "You are Streamer.", providerId: or.id, model: "stub/streamer-1" })).json;
  assert.equal((await api(base, "PUT", `/api/providers/${or.id}`, { enabled: false })).status, 200);

  const stored = (await api(base, "GET", `/api/bots/${bot.id}`)).json;
  assert.deepEqual([stored.providerId, stored.model], [or.id, "stub/streamer-1"]);
  assert.deepEqual((await api(base, "GET", "/api/providers")).json.find((p: any) => p.id === or.id).usedBy, ["Streamer"]);
  assert.equal((await api(base, "PATCH", `/api/bots/${bot.id}`, { name: "Streamer 2" })).json.providerId, or.id, "an edit that does not name a provider keeps it");

  const conv = (await api(base, "POST", `/api/bots/${bot.id}/conversations`, {})).json;
  const res = await fetch(`${base}/api/conversations/${conv.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "ping?" }) });
  const stream = await res.text();
  assert.deepEqual([...stream.matchAll(/"type":"text","text":"([^"]*)"/g)].map((m) => m[1]), ["po", "ng"]);
  assert.equal(stubCalls.find((c) => c.url === "/chat/completions")?.auth, `Bearer ${GOOD_KEY}`, "its key is still used");
  assert.equal(codex.enabled, true);
});

test("a database from before providers could be turned off gains the column with every provider on, and the oldest as default", () => {
  const before = mkdtempSync(join(tmp, "migrations-"));
  cpSync(MIGRATIONS_DIR, before, { recursive: true, filter: (src) => !(src.endsWith(".sql") && basename(src) >= "0024") });
  const path = join(tmp, "old.db");
  const old = new DatabaseSync(path);
  old.exec("PRAGMA foreign_keys = ON;");
  migrate(old, before);
  const add = old.prepare("INSERT INTO providers (id, owner_id, name, kind, created_at) VALUES (?, ?, ?, 'claude_cli', ?)");
  add.run("p2", LOCAL_OWNER, "newer", "2026-02-01T00:00:00.000Z");
  add.run("p1", LOCAL_OWNER, "older", "2026-01-01T00:00:00.000Z");
  migrate(old);
  const vault = createVault(old, loadMasterKey(join(tmp, "vault.key")));
  assert.deepEqual(vault.list(LOCAL_OWNER).map((p) => [p.name, p.enabled]), [["older", true], ["newer", true]]);
  assert.equal(vault.defaultProviderId(LOCAL_OWNER), "p1");
  assert.equal(old.prepare("SELECT count(*) AS n FROM provider_defaults").get()?.n, 0, "nothing was written for the owner: the default is worked out");
  old.close();
});
