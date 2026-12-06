import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import { createBots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { CatalogUnavailable, createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault, PROVIDER_KINDS } from "../src/vault/vault.ts";
import { loadAssets, PROVIDER_ICONS } from "../src/web/assets.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createSearch } from "../src/search/search.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createModelPrefs } from "../src/providers/model-prefs.ts";
import { createModelsApi } from "../src/web/models.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import type { ProviderId } from "../src/vault/vault.ts";

const WEB = join(import.meta.dirname, "..", "src", "web");

const GOOD_KEY = "sk-or-v1-GOOD-KEY-MARKER-0123456789abcdef";
const BAD_KEY = "sk-or-v1-BAD-KEY-MARKER-fedcba9876543210";
const KEYS = {
  openrouter: [GOOD_KEY, "sk-or-v1-SECOND-KEY-MARKER-abcdef01234567wxyz"],
  claude_cli: ["sk-ant-api03-CLAUDE-KEY-MARKER-0123456789wxyz", "sk-ant-api03-CLAUDE-SECOND-MARKER-9876543210abcd"],
  codex_cli: ["sk-proj-CODEX-KEY-MARKER-0123456789klmn", "sk-proj-CODEX-SECOND-MARKER-9876543210efgh"],
} as const;
const REFUSED_KEYS = { openrouter: BAD_KEY, claude_cli: "sk-ant-api03-REFUSED-MARKER-0123456789zzzz", codex_cli: "sk-proj-REFUSED-MARKER-0123456789zzzz" } as const;
const ACCEPTED = new Set<string>(Object.values(KEYS).flat());
const BOB = "bob" as OwnerId;
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

let tmp: string;
let stub: Server;
let stubPort: number;
let stubCalls: { method: string; url: string; auth?: string; apiKey?: string; body: string }[];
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
      stubCalls.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, apiKey: req.headers["x-api-key"] as string | undefined, body });
      if (req.url?.startsWith("/v1/models")) {
        const key = req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /, "");
        const ok = typeof key === "string" && ACCEPTED.has(key);
        res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" }).end(JSON.stringify(ok ? { data: [] } : { error: { message: "invalid x-api-key" } }));
      } else if (req.url === "/key") {
        const ok = ACCEPTED.has(req.headers.authorization?.replace(/^Bearer /, "") ?? "");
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
  const providers = createProviders(db, vault, { openRouter: { baseUrl: `http://127.0.0.1:${stubPort}` }, keyCheck: { anthropicBaseUrl: `http://127.0.0.1:${stubPort}`, openaiBaseUrl: `http://127.0.0.1:${stubPort}` }, codexCommand: codex, claudeCommand: claude });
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
    approvals: createApprovalsApi(stack),
    memories: createMemoriesApi({ memories: createMemories(stack.db), bots: stack.bots }),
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
  assert.deepEqual(Object.keys(or.json).sort(), ["acp", "createdAt", "defaultModel", "enabled", "hasKey", "id", "isDefault", "keyLast4", "kind", "name", "starterBot", "usedBy"]);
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

const addKind = async (base: string, kind: keyof typeof KEYS) =>
  (await api(base, "POST", "/api/providers", kind === "openrouter" ? { name: kind, kind, apiKey: GOOD_KEY } : { name: kind, kind })).json.id as string;
const keyOf = (id: string): string | null => {
  try {
    return stack.vault.useSecret(LOCAL_OWNER, id as ProviderId, (s) => s);
  } catch {
    return null;
  }
};

test("a key is added, replaced and removed on any kind of provider, checked first, and the page only ever hears whether it is set and the last four", async () => {
  const base = await serve(LOCAL_OWNER);
  for (const kind of ["openrouter", "claude_cli", "codex_cli"] as const) {
    const id = await addKind(base, kind);
    const [first, second] = KEYS[kind];
    const view = (key: string) => ({ hasKey: true, keyLast4: key.slice(-4), kind, id });
    stubCalls.length = 0;

    if (kind === "openrouter") assert.deepEqual([(await api(base, "GET", "/api/providers")).json.find((p: any) => p.id === id).keyLast4], [GOOD_KEY.slice(-4)]);
    else assert.deepEqual((await api(base, "GET", "/api/providers")).json.find((p: any) => p.id === id), { ...(await api(base, "GET", "/api/providers")).json.find((p: any) => p.id === id), hasKey: false, keyLast4: null });

    const added = await api(base, "PUT", `/api/providers/${id}/key`, { apiKey: `  ${first}  ` });
    assert.equal(added.status, 200, kind);
    assert.deepEqual({ hasKey: added.json.hasKey, keyLast4: added.json.keyLast4, kind: added.json.kind, id: added.json.id }, view(first));
    assert.equal(keyOf(id), first);

    const replaced = await api(base, "PUT", `/api/providers/${id}/key`, { apiKey: second });
    assert.deepEqual([replaced.status, replaced.json.keyLast4], [200, second.slice(-4)]);
    assert.equal(keyOf(id), second);
    assert.deepEqual(stubCalls.map((c) => c.apiKey ?? c.auth).filter((v) => v?.includes("MARKER")).map((v) => v!.replace(/^Bearer /, "")), [first, second], `${kind}: each key was checked with its provider before it was stored`);

    const removed = await api(base, "DELETE", `/api/providers/${id}/key`);
    assert.deepEqual([removed.status, removed.json.hasKey, removed.json.keyLast4], [200, false, null]);
    assert.equal(keyOf(id), null);
    const listed = (await api(base, "GET", "/api/providers")).json.find((p: any) => p.id === id);
    assert.deepEqual([listed.kind, listed.hasKey, listed.keyLast4], [kind, false, null], "the provider stays on the page");
    assert.equal((await api(base, "DELETE", `/api/providers/${id}/key`)).status, 200, "removing again is harmless");
  }
  assert.ok(responses.every((r) => !Object.values(KEYS).flat().some((k) => r.includes(k))), "no response ever contained a key");

  stack.db.close();
  dbClosed = true;
  for (const file of [join(tmp, "app.db"), join(tmp, "app.db-wal")].filter(existsSync)) {
    const bytes = readFileSync(file);
    for (const k of Object.values(KEYS).flat()) assert.ok(!bytes.includes(k), "no key is in the database file");
  }
});

test("a key the provider refuses, one with the wrong shape, or one that cannot be checked is not stored, and the key already there stays", async () => {
  const base = await serve(LOCAL_OWNER);
  for (const kind of ["openrouter", "claude_cli", "codex_cli"] as const) {
    const id = await addKind(base, kind);
    assert.equal((await api(base, "PUT", `/api/providers/${id}/key`, { apiKey: KEYS[kind][0] })).status, 200);

    const refused = await api(base, "PUT", `/api/providers/${id}/key`, { apiKey: REFUSED_KEYS[kind] });
    assert.equal(refused.status, 400, kind);
    assert.match(refused.json.error, /did not accept this key \(401\).*Nothing was changed/);
    assert.ok(!refused.text.includes(REFUSED_KEYS[kind]));
    assert.equal(keyOf(id), KEYS[kind][0], `${kind}: the old key is still stored`);
  }

  const claudeId = (await api(base, "GET", "/api/providers")).json.find((p: any) => p.kind === "claude_cli").id;
  const codexId = (await api(base, "GET", "/api/providers")).json.find((p: any) => p.kind === "codex_cli").id;
  stubCalls.length = 0;
  for (const [id, key] of [[claudeId, "sk-proj-an-openai-key-0123456789"], [codexId, "sk-ant-api03-an-anthropic-key-0123456789"], [claudeId, "not a key"]] as const) {
    const wrong = await api(base, "PUT", `/api/providers/${id}/key`, { apiKey: key });
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.error, /does not look like an (Anthropic|OpenAI) API key.*Nothing was changed/);
    assert.ok(!wrong.text.includes(key));
  }
  assert.deepEqual(stubCalls, [], "a key with the wrong shape is never sent anywhere");

  await new Promise((r) => stub.close(r));
  for (const id of [claudeId, codexId]) {
    const down = await api(base, "PUT", `/api/providers/${id}/key`, { apiKey: KEYS[id === claudeId ? "claude_cli" : "codex_cli"][1] });
    assert.equal(down.status, 502);
    assert.match(down.json.error, /Could not check the key, so nothing was changed/);
    assert.equal(keyOf(id), KEYS[id === claudeId ? "claude_cli" : "codex_cli"][0]);
    assert.ok(!Object.values(KEYS).flat().some((k) => down.text.includes(k)));
  }
  stub = createServer(); // afterEach closes it
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
});

test("a key request is checked: it needs an object with text, a provider that exists, and it belongs to its owner", async () => {
  const alice = await serve(LOCAL_OWNER);
  const bob = await serve(BOB);
  const id = await addKind(alice, "claude_cli");
  await api(alice, "PUT", `/api/providers/${id}/key`, { apiKey: KEYS.claude_cli[0] });

  for (const [label, body, message] of [
    ["not an object", ["x"], /send \{ apiKey \}/],
    ["no key", {}, /apiKey must be text/],
    ["number", { apiKey: 5 }, /apiKey must be text/],
    ["blank", { apiKey: "   " }, /send the API key/],
    ["too long", { apiKey: "k".repeat(513) }, /at most 512/],
  ] as const) {
    const r = await api(alice, "PUT", `/api/providers/${id}/key`, body);
    assert.equal(r.status, 400, label);
    assert.match(r.json.error, message, label);
  }
  assert.equal((await api(alice, "PUT", "/api/providers/nope/key", { apiKey: KEYS.claude_cli[1] })).status, 404);
  assert.equal((await api(alice, "DELETE", "/api/providers/nope/key")).status, 404);

  stubCalls.length = 0;
  assert.equal((await api(bob, "PUT", `/api/providers/${id}/key`, { apiKey: KEYS.claude_cli[1] })).status, 404);
  assert.equal((await api(bob, "DELETE", `/api/providers/${id}/key`)).status, 404);
  assert.deepEqual(stubCalls, [], "another owner's attempt never reaches the provider");
  assert.equal(keyOf(id), KEYS.claude_cli[0], "Alice's key is unchanged");
  assert.equal((await api(alice, "GET", "/api/providers")).json[0].hasKey, true);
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
  assert.deepEqual(Object.keys(made.json).sort(), ["backupModel", "backupProviderId", "color", "createdAt", "description", "effort", "effortSeq", "id", "instructions", "model", "name", "picture", "providerId", "setupState", "skills", "toolScope", "tools", "workspacePath"]);
  assert.equal(made.json.setupState, "done", "a bot made with instructions, and not asked to set up, has nothing to interview");
  assert.equal(made.json.toolScope, null, "a bot made through the dialog has no scope, so every tool");
  assert.deepEqual([made.json.name, made.json.instructions, made.json.model, made.json.tools], ["Coder", "Be careful.", "sonnet", ["web_search", "workspace_files"]]);
  assert.equal(made.json.workspacePath, join(tmp, "workspaces", made.json.id));
  assert.ok(statSync(made.json.workspacePath).isDirectory());
  assert.deepEqual(readdirSync(made.json.workspacePath), []);

  assert.deepEqual((await api(base, "GET", `/api/bots/${made.json.id}`)).json, made.json);
  const list = (await api(base, "GET", "/api/bots")).json;
  assert.deepEqual(list, [{ id: made.json.id, name: "Coder", model: "sonnet", color: null, picture: null, setupState: "done" }], "the list stays short and shows no instructions");
  assert.deepEqual((await api(base, "GET", "/api/providers")).json[0].usedBy, ["Coder"]);
  assert.equal((await api(base, "GET", "/api/tools")).status, 404, "the page no longer needs the list of tools to offer");
  assert.equal((await api(base, "GET", "/api/skills")).status, 404, "nor the list of skills");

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
  assert.deepEqual((await api(base, "GET", "/api/bots")).json, [{ id: made.id, name: "Coder", model: "sonnet", color: "teal", picture: null, setupState: "done" }]);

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

test("text with half of a UTF-16 pair is refused and saves nothing, and an emoji sent as an escaped pair is kept", async () => {
  const base = await serve(LOCAL_OWNER);
  const refused = await api(base, "POST", "/api/providers", { name: "a\ud800", kind: "claude_cli" });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /broken character/);
  assert.deepEqual((await api(base, "GET", "/api/providers")).json, []);

  const emoji = await fetch(`${base}/api/providers`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"name":"\\ud83d\\ude00 claude","kind":"claude_cli"}' });
  assert.equal(emoji.status, 201);
  assert.equal(((await emoji.json()) as { name: string }).name, "😀 claude");

  const provider = (await addOpenRouter(base)).json;
  const bot = (await api(base, "POST", "/api/bots", { name: "Echo", instructions: "", providerId: provider.id, model: "stub/streamer-1" })).json;
  const conv = (await api(base, "POST", `/api/bots/${bot.id}/conversations`, {})).json;
  assert.equal((await api(base, "POST", `/api/conversations/${conv.id}/messages`, { content: "hi \udc00" })).status, 400);
  assert.deepEqual((await api(base, "GET", `/api/conversations/${conv.id}/messages`)).json, []);
  assert.equal(stubCalls.some((c) => c.url === "/chat/completions"), false, "the bot was never asked");
});

test("providers come with enabled and isDefault, the default switches in one write, and the default cannot be turned off", async () => {
  const base = await serve(LOCAL_OWNER);
  const a = (await addOpenRouter(base, "a")).json;
  const b = (await addOpenRouter(base, "b")).json;
  const view = async () => (await api(base, "GET", "/api/providers")).json.map((p: any) => [p.name, p.enabled, p.isDefault]);
  assert.deepEqual(await view(), [["a", true, true], ["b", true, false]], "the first provider is the default, and all are on");

  const off = await api(base, "PUT", `/api/providers/${b.id}`, { enabled: false });
  assert.deepEqual([off.status, off.json.enabled, off.json.isDefault], [200, false, false]);
  assert.deepEqual(await view(), [["a", true, true], ["b", false, false]]);

  const refused = await api(base, "PUT", `/api/providers/${a.id}`, { enabled: false });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /default for new bots/);
  assert.deepEqual(await view(), [["a", true, true], ["b", false, false]], "the refused change left the default on");

  // Making an off provider the default turns it on and moves the default in the same write.
  const made = await api(base, "PUT", "/api/settings/default-provider", { id: b.id });
  assert.deepEqual([made.status, made.json], [200, { defaultProviderId: b.id }]);
  assert.deepEqual(await view(), [["a", true, false], ["b", true, true]]);
  assert.equal((await api(base, "PUT", `/api/providers/${a.id}`, { enabled: false })).status, 200, "the old default can be turned off now");
});

test("turning a provider on or off, or the default, is checked: bad bodies are 400, unknown ids are 404, and another owner's provider is 404", async () => {
  const base = await serve(LOCAL_OWNER);
  const mine = (await addOpenRouter(base, "mine")).json;
  const missing = "00000000-0000-0000-0000-000000000000";
  const before = (await api(base, "GET", "/api/providers")).text;

  for (const body of [{}, { enabled: "no" }, { enabled: null }, [true]]) assert.equal((await api(base, "PUT", `/api/providers/${mine.id}`, body)).status, 400);
  for (const body of [{}, { id: 7 }, { id: null }, ["x"]]) assert.equal((await api(base, "PUT", "/api/settings/default-provider", body)).status, 400);
  assert.equal((await api(base, "PUT", `/api/providers/${missing}`, { enabled: false })).status, 404);
  assert.equal((await api(base, "PUT", "/api/settings/default-provider", { id: missing })).status, 404);

  stack.vault.add(BOB, { name: "bobs", kind: "claude_cli" });
  const bobBase = await serve(BOB);
  assert.equal((await api(bobBase, "PUT", `/api/providers/${mine.id}`, { enabled: false })).status, 404);
  assert.equal((await api(bobBase, "PUT", "/api/settings/default-provider", { id: mine.id })).status, 404);
  assert.equal((await api(base, "GET", "/api/providers")).text, before, "none of that changed anything");
  assert.deepEqual((await api(bobBase, "GET", "/api/providers")).json.map((p: any) => [p.name, p.enabled, p.isDefault]), [["bobs", true, true]]);
});

test("a provider turned off is still listed, and a bot already on it keeps its model and keeps answering", async () => {
  const base = await serve(LOCAL_OWNER);
  await addOpenRouter(base, "first");
  const second = (await addOpenRouter(base, "second")).json;
  const bot = (await api(base, "POST", "/api/bots", { name: "Streamer", instructions: "You are Streamer.", providerId: second.id, model: "stub/streamer-1" })).json;
  assert.equal((await api(base, "PUT", `/api/providers/${second.id}`, { enabled: false })).status, 200);

  const listed = (await api(base, "GET", "/api/providers")).json.find((p: any) => p.id === second.id);
  assert.deepEqual([listed.enabled, listed.usedBy], [false, ["Streamer"]]);
  const kept = (await api(base, "GET", `/api/bots/${bot.id}`)).json;
  assert.deepEqual([kept.providerId, kept.model], [second.id, "stub/streamer-1"]);

  const conv = (await api(base, "POST", `/api/bots/${bot.id}/conversations`, {})).json;
  const res = await fetch(`${base}/api/conversations/${conv.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "ping?" }) });
  assert.deepEqual([...(await res.text()).matchAll(/"type":"text","text":"([^"]*)"/g)].map((m) => m[1]), ["po", "ng"]);
});

test("a model hidden from the picker is not listed, but its id can still be typed as a bot's model", async () => {
  const base = await serve(LOCAL_OWNER);
  const provider = (await addOpenRouter(base)).json;
  const listed = async () => (await api(base, "GET", `/api/providers/${provider.id}/models`)).json.map((m: any) => m.id);
  const all = await listed();
  const hidden = all[0];
  assert.ok(all.length > 1, "the stub lists several models");

  assert.equal((await api(base, "PUT", `/api/providers/${provider.id}/visibility`, { model: hidden, shown: false })).status, 200);
  assert.ok(!(await listed()).includes(hidden), "the picker and the new-bot dialog read this list, so the hidden model is gone from it");

  const made = await api(base, "POST", "/api/bots", { name: "Typed", instructions: "x", providerId: provider.id, model: hidden });
  assert.equal(made.status, 201, "typing the id still works");
  assert.equal(made.json.model, hidden);
  const odd = await api(base, "POST", "/api/bots", { name: "Odd", instructions: "x", providerId: provider.id, model: "not/in-any-list" });
  assert.equal(odd.status, 201, "an id that is in no list is saved as typed");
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
    approvals: createApprovalsApi(stack),
    memories: createMemoriesApi({ memories: createMemories(stack.db), bots: stack.bots }),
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
  // The Tool permissions screen is gone, so no row, section or link points at it.
  assert.doesNotMatch(got["/settings"]!.body, /Tool permissions|data-slug="permissions"|settings\/permissions|perm-rules/);

  // The Add provider dialog (#176) holds a masked key field, and the page never holds a key.
  assert.match(got["/settings"]!.body, /<dialog id="add-provider"/);
  assert.match(got["/settings"]!.body, /<input id="provider-key" type="password"/);
  assert.ok(!got["/settings"]!.body.includes(GOOD_KEY));

  // Each provider kind's icon is served as a PNG, byte for byte the file in src/web/icons.
  for (const kind of PROVIDER_KINDS) {
    const res = await fetch(base + PROVIDER_ICONS[kind]);
    assert.equal(res.status, 200, kind);
    assert.equal(res.headers.get("content-type"), "image/png", kind);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", kind);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), readFileSync(join(WEB, PROVIDER_ICONS[kind])), kind);
  }
});

test("Settings' Providers section is a grouped list that opens one page per provider, with switches, and no Remove button", () => {
  const html = readFileSync(join(import.meta.dirname, "..", "src", "web", "settings.html"), "utf8");
  const css = readFileSync(join(import.meta.dirname, "..", "src", "web", "app.css"), "utf8");
  // One address per provider, and only Providers has a page below it: "Settings links to pages that still ship" runs the route.
  for (const id of ["provider-search", "providers", "provider-page", "provider-enabled", "default-provider", "models", "models-count", "models-reset", "models-hide-all", "model-search", "models-more"]) {
    assert.ok(html.includes(`id="${id}"`), `the page has #${id}`);
  }
  // Turned on is a real switch, and the look of a switch is in the shared stylesheet. The default provider is a select on the list, not a switch on each page.
  assert.match(html, /<input id="provider-enabled" type="checkbox" role="switch"/);
  assert.match(html, /<select id="default-provider"/);
  assert.doesNotMatch(html, /id="provider-default"/);
  assert.match(css, /input\[role="switch"\]:checked/);
  // Groups, the default chip and the saves go through the routes that exist.
  assert.match(html, /\["On", found\.filter/);
  assert.match(html, /"\/api\/settings\/default-provider"/);
  assert.match(html, /"\/api\/providers\/" \+ p\.id, \{ enabled: on \}/);
  // The per-provider Remove control is gone (#179); only a key can be removed from a page (#362). Add provider (#176) is a button beside the search that opens a dialog and posts to the route.
  assert.doesNotMatch(html, /Click again to remove(?! the key)|send\("DELETE", "\/api\/providers\/" \+ p\.id\)/);
  assert.match(html, /<button id="provider-add-open" class="primary" type="button" aria-haspopup="dialog">Add provider<\/button>/);
  assert.match(html, /send\("POST", "\/api\/providers", body\)/);
  // The first-run steps still link to #provider-form, which no element has now, so it opens Providers.
  assert.doesNotMatch(html, /id="provider-form"/);
  assert.match(html, /const MOVED = \{ "provider-form": "providers" \}/);
  // A row and a provider's page show the kind's icon, or the first letter.
  assert.match(html, /src: "\/icons\/" \+ p\.kind \+ "\.png"/);
});

/** The PNG signature, then the IHDR chunk with the width and height. */
function pngSize(bytes: Buffer): { width: number; height: number } {
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG signature");
  assert.equal(bytes.toString("latin1", 12, 16), "IHDR", "IHDR comes first");
  assert.equal(bytes.toString("latin1", bytes.length - 8, bytes.length - 4), "IEND", "the file ends with IEND");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

test("every provider kind has an official icon, a real square PNG of at least 48px, and no icon is left without a kind", () => {
  const assets = loadAssets();
  const files = readdirSync(join(WEB, "icons")).sort();
  assert.deepEqual(files, PROVIDER_KINDS.map((kind) => `${kind}.png`).sort(), "one icon per kind, nothing else");
  for (const kind of PROVIDER_KINDS) {
    const path = PROVIDER_ICONS[kind];
    assert.equal(path, `/icons/${kind}.png`, kind);
    const bytes = readFileSync(join(WEB, path));
    const { width, height } = pngSize(bytes);
    assert.equal(width, height, `${kind} is square, so the mark never stretches it`);
    assert.ok(width >= 48, `${kind} is at least 48px, so a 40px mark stays sharp`);
    assert.ok(bytes.length < 16 * 1024, `${kind} is small`);
    assert.equal(assets[path]?.type, "image/png", `${kind} is served as image/png`);
    assert.deepEqual(assets[path]?.body, bytes, `${kind} is served as the file`);
  }
  assert.throws(() => pngSize(Buffer.from("<svg></svg>")), "a file that is not a PNG fails the check");
});

/** The Settings page's address-to-section choice, run as the page has it: the block between its markers, with no DOM. */
type Picked = { slug: string; id: string | null; provider: string | null; unknown?: boolean };
type Pick = (hash: string, page: { has(slug: string): boolean; holder(id: string): string | null }) => Picked;
function settingsRoute(): { html: string; pickRoute: Pick; slugs: string[]; holder: (id: string) => string | null } {
  const html = String(loadAssets()["/settings"]!.body);
  const start = html.indexOf("// settings route: start");
  const end = html.indexOf("// settings route: end");
  assert.ok(start > 0 && end > start, "the page marks its route block");
  const pickRoute = runInNewContext(`${html.slice(start, end)}\npickRoute`) as Pick;
  const sections = [...html.matchAll(/<section class="sec"[^>]*data-slug="([a-z]+)"[^>]*>([\s\S]*?)<\/section>/g)];
  const owner = new Map(sections.flatMap(([, slug, body]) => [...body!.matchAll(/\bid="([^"]+)"/g)].map((m) => [m[1]!, slug!] as const)));
  return { html, pickRoute, slugs: sections.map((m) => m[1]!), holder: (id) => owner.get(id) ?? null };
}
/** Where an address lands. */
function landing(hash: string): Picked {
  const { pickRoute, slugs, holder } = settingsRoute();
  return { ...pickRoute(hash, { has: (s) => slugs.includes(s), holder }) };
}

test("Settings has no About me form or search words, and nothing links to it (#/settings/about is now the app's About page)", () => {
  const assets = loadAssets();
  const html = String(assets["/settings"]!.body);
  assert.doesNotMatch(html, /About me|about-(form|text|save|status)|\/api\/about-me|aboutMe/);
  assert.doesNotMatch(html, /data-words="[^"]*\bprofile\b/, "no section is found by the old About me search words");
  for (const [path, { body }] of Object.entries(assets)) {
    if (typeof body !== "string") continue; // the icons are PNGs
    assert.doesNotMatch(body, /About me|\/api\/about-me/, `${path} has no About me link or call`);
  }
});

test("Settings has no Devices page, row, icon, script or search words, and nothing calls the laptop API", () => {
  const assets = loadAssets();
  const html = String(assets["/settings"]!.body);
  assert.doesNotMatch(html, /data-slug="devices"|settings\/devices|i-laptop|id="(dev|sec)-|Pair a laptop|Stop everything|Secrets a bot can type/);
  assert.doesNotMatch(html, /data-words="[^"]*\b(laptop|pairing|screenshots)\b/, "no section is found by the old Devices search words");
  for (const [path, { body }] of Object.entries(assets)) {
    if (typeof body !== "string") continue; // the icons are PNGs
    assert.doesNotMatch(body, /settings\/devices|\/api\/devices|\/api\/computer-secrets/, `${path} has no Devices link or laptop call`);
  }
});

test("old Devices links open Providers and put the address right", () => {
  for (const old of ["#/settings/devices", "#dev-list", "#dev-pair", "#sec-form"]) {
    assert.deepEqual(landing(old), { slug: "providers", id: null, provider: null, unknown: true }, old);
  }
});

test("plain Settings, removed pages and unknown addresses open Providers, which leads the Models group", () => {
  const { html, slugs } = settingsRoute();
  const rows = [...html.matchAll(/<a class="nav-row"[^>]*data-slug="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(rows, ["appearance", "providers", "fallback", "servers", "transcription", "about"]);
  assert.deepEqual([...rows].sort(), [...slugs].sort(), "every row opens a section and every section has a row");
  assert.match(html, /const DEFAULT_SECTION = "providers";/);
  assert.deepEqual(landing(""), { slug: "providers", id: null, provider: null, unknown: false }, "plain /settings");
  for (const old of ["devices", "schedules", "watches", "triggers", "data", "permissions", "bots", "memories", "nonsense", "account"]) {
    assert.ok(!slugs.includes(old), `no section answers #/settings/${old}`);
    assert.deepEqual(landing(`#/settings/${old}`), { slug: "providers", id: null, provider: null, unknown: true }, `#/settings/${old}`);
  }
  for (const odd of ["#zzz", "#%E0%A4%A", "#toString", "#__proto__", "#/settings/", "#/settings/fallback/0123", "#/settings/servers/00000000-0000-0000-0000-000000000000"]) {
    assert.equal(landing(odd).slug, "providers", odd);
    assert.equal(landing(odd).unknown, true, `${odd} is put right in the address bar`);
  }
});

test("Settings links to pages that still ship open those pages", () => {
  for (const slug of ["appearance", "providers", "fallback", "servers", "about"]) {
    assert.deepEqual(landing(`#/settings/${slug}`), { slug, id: null, provider: null }, `#/settings/${slug}`);
  }
  const id = "0123abcd-0000-4000-8000-00000000abcd";
  assert.deepEqual(landing(`#/settings/providers/${id}`), { slug: "providers", id: null, provider: id }, "one provider's page");
  assert.deepEqual(landing("#provider-form"), { slug: "providers", id: null, provider: null }, "the first-run steps' link");
  assert.deepEqual(landing("#srv-list"), { slug: "servers", id: "srv-list", provider: null }, "an element's id opens the section that holds it");
});

test("Settings has no Account page, row, search words or Sign out of all devices, and Sign out sits in the footer", () => {
  const { html, slugs } = settingsRoute();
  assert.doesNotMatch(html, /data-slug="account"|settings\/account|id="account|data-sign-in|sign-out-all|logout-all|Sign out of all devices|i-lock|npm run reset-password/);
  assert.doesNotMatch(html, /data-words="[^"]*\b(sign out|log out|session|sessions|password)\b/, "no section is found by the old Account search words");
  assert.ok(!slugs.includes("account"));
  assert.deepEqual(landing("#/settings/account"), { slug: "providers", id: null, provider: null, unknown: true }, "an old Account link opens Providers and the address is put right");
  assert.deepEqual(landing("#account-status"), { slug: "providers", id: null, provider: null, unknown: true }, "so does a link to an element that was on Account");
  const foot = /<div class="side-foot">([\s\S]*?)<\/div>/.exec(html)![1]!;
  assert.match(foot, /<button id="sign-out" class="quiet" type="button" hidden>Sign out<\/button>/, "hidden until the server says a sign-in is asked for");
  assert.match(html, /\$\("sign-out"\)\.hidden = !s\.signInRequired/);
  assert.equal(html.match(/\/api\/auth\/logout/g)!.length, 1, "the page calls only the one-session sign-out");
  assert.match(html, /api\("\/api\/auth\/logout", \{ method: "POST" \}\)/);
});

test("Settings has no Bots section, and no page links to Settings to create or edit a bot", () => {
  const assets = loadAssets();
  const html = String(assets["/settings"]!.body);
  assert.doesNotMatch(html, /data-slug="bots"|settings\/bots/, "no row, section or link answers #/settings/bots");
  assert.doesNotMatch(html, /id="(bots|bot-form|bots-label|bots-title|g-bots)"/, "no bot list, bot form or Bots group is left");
  assert.doesNotMatch(html, /\.get\("(edit|new)"\)/, "Settings does not read ?edit= or ?new= to open a bot");
  for (const [path, { body }] of Object.entries(assets)) {
    if (typeof body !== "string") continue; // the icons are PNGs
    assert.doesNotMatch(body, /\/settings\?(new=1|edit=)/, `${path} has no link that creates or edits a bot in Settings`);
  }
});

test("the About me API is gone, and a row saved before stays in the database", async () => {
  stack.db.prepare("INSERT INTO about_me (owner_id, text) VALUES (?, ?)").run(LOCAL_OWNER, "FAKE PROFILE: prefers metric units.");
  const mine = await serve(LOCAL_OWNER);
  assert.equal((await api(mine, "GET", "/api/about-me")).status, 404);
  assert.equal((await api(mine, "PUT", "/api/about-me", { text: "replaced" })).status, 404);
  assert.deepEqual({ ...(stack.db.prepare("SELECT owner_id, text FROM about_me").get() as object) }, { owner_id: LOCAL_OWNER, text: "FAKE PROFILE: prefers metric units." });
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

test("a provider's default model is saved, comes back with the provider list, can be changed and cleared, and belongs to that provider", async () => {
  const base = await serve(LOCAL_OWNER);
  const a = (await addOpenRouter(base, "a")).json;
  const b = (await addOpenRouter(base, "b")).json;
  const view = async () => (await api(base, "GET", "/api/providers")).json.map((p: any) => [p.name, p.defaultModel]);
  assert.deepEqual(await view(), [["a", null], ["b", null]], "a new provider has no default");

  const saved = await api(base, "PUT", `/api/providers/${a.id}/default-model`, { model: "  openai/gpt-5  " });
  assert.deepEqual([saved.status, saved.json.defaultModel], [200, "openai/gpt-5"], "the id is trimmed");
  assert.deepEqual(await view(), [["a", "openai/gpt-5"], ["b", null]], "it is there on reload, and b has none");
  await api(base, "PUT", `/api/providers/${a.id}/default-model`, { model: "openai/gpt-6" });
  assert.deepEqual(await view(), [["a", "openai/gpt-6"], ["b", null]], "a second save replaces the first");

  const cleared = await api(base, "DELETE", `/api/providers/${a.id}/default-model`);
  assert.deepEqual([cleared.status, cleared.json.defaultModel], [200, null]);
  assert.deepEqual(await view(), [["a", null], ["b", null]]);
  await api(base, "PUT", `/api/providers/${b.id}/default-model`, { model: "m/one" });
  assert.equal((await api(base, "PUT", `/api/providers/${b.id}/default-model`, { model: null })).json.defaultModel, null, "null clears it too");
  assert.equal((await api(base, "DELETE", `/api/providers/${b.id}/default-model`)).status, 200, "clearing nothing is fine");
});

test("a default model is stored as typed, even when it is hidden or not listed, and visibility and the default never change each other", async () => {
  const base = await serve(LOCAL_OWNER);
  const p = (await addOpenRouter(base)).json;
  const models = async () => (await api(base, "GET", `/api/providers/${p.id}/models`)).json.map((m: any) => m.id);
  const shown = await models();
  assert.ok(shown.length > 1, "the fixture lists models");
  const [first, second] = shown as [string, string];

  await api(base, "PUT", `/api/providers/${p.id}/default-model`, { model: first });
  assert.equal((await api(base, "GET", `/api/providers/${p.id}/catalog`)).json.prefs, null, "choosing a default leaves visibility alone");
  assert.deepEqual(await models(), shown);

  await api(base, "PUT", `/api/providers/${p.id}/visibility`, { model: first, shown: false });
  assert.ok(!(await models()).includes(first), "the default is hidden now");
  assert.equal((await api(base, "GET", "/api/providers")).json[0].defaultModel, first, "and still stored");
  await api(base, "PUT", `/api/providers/${p.id}/visibility`, { base: "none" });
  await api(base, "DELETE", `/api/providers/${p.id}/visibility`);
  assert.equal((await api(base, "GET", "/api/providers")).json[0].defaultModel, first, "Hide all and Reset to default keep it");

  await api(base, "DELETE", `/api/providers/${p.id}/default-model`);
  assert.deepEqual(await models(), shown, "clearing the default does not hide or show anything");
  await api(base, "PUT", `/api/providers/${p.id}/visibility`, { model: second, shown: false });
  await api(base, "DELETE", `/api/providers/${p.id}/default-model`);
  assert.ok(!(await models()).includes(second), "nor does it undo a hidden model");

  const typed = "not/in-any-list-" + "x".repeat(200 - "not/in-any-list-".length);
  assert.equal(typed.length, 200);
  assert.equal((await api(base, "PUT", `/api/providers/${p.id}/default-model`, { model: typed })).json.defaultModel, typed, "an id no list has, at the 200 limit");
});

test("a default model is checked: bad bodies and a long id are 400, an unknown provider is 404, and another owner's provider is 404 and unchanged", async () => {
  const base = await serve(LOCAL_OWNER);
  const mine = (await addOpenRouter(base, "mine")).json;
  await api(base, "PUT", `/api/providers/${mine.id}/default-model`, { model: "m/kept" });
  const before = (await api(base, "GET", "/api/providers")).text;
  const url = `/api/providers/${mine.id}/default-model`;

  for (const body of [{}, { model: 7 }, { model: "" }, { model: "   " }, { model: "x".repeat(201) }, ["m"]]) assert.equal((await api(base, "PUT", url, body)).status, 400, JSON.stringify(body).slice(0, 40));
  assert.equal((await api(base, "PUT", "/api/providers/00000000-0000-0000-0000-000000000000/default-model", { model: "m/x" })).status, 404);

  stack.vault.add(BOB, { name: "bobs", kind: "claude_cli" });
  const bobBase = await serve(BOB);
  assert.equal((await api(bobBase, "PUT", url, { model: "m/bobs" })).status, 404);
  assert.equal((await api(bobBase, "DELETE", url)).status, 404);
  assert.equal((await api(base, "GET", "/api/providers")).text, before, "none of that changed anything");
  assert.deepEqual((await api(bobBase, "GET", "/api/providers")).json.map((p: any) => p.defaultModel), [null]);
});

test("removing a provider removes its default model, and a provider added later does not inherit it", async () => {
  const base = await serve(LOCAL_OWNER);
  const p = (await addOpenRouter(base, "gone")).json;
  await api(base, "PUT", `/api/providers/${p.id}/default-model`, { model: "m/one" });
  const count = () => (stack.db.prepare("SELECT count(*) AS n FROM provider_default_models").get() as { n: number }).n;
  assert.equal(count(), 1);
  assert.equal((await api(base, "DELETE", `/api/providers/${p.id}`)).status, 200);
  assert.equal(count(), 0);
  const again = (await addOpenRouter(base, "gone")).json;
  assert.equal(again.defaultModel, null);
});

test("the Providers page has a Default model select that saves through the default-model route, and Fallback starts from the provider's default", () => {
  const html = readFileSync(join(WEB, "settings.html"), "utf8");
  assert.match(html, /<select id="default-model"/);
  assert.match(html, /"\/api\/providers\/" \+ p\.id \+ "\/default-model"/);
  assert.match(html, /provider\.defaultModel/);
});
