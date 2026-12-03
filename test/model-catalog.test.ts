import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createModelPrefs } from "../src/providers/model-prefs.ts";
import { CatalogUnavailable, createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSearch } from "../src/search/search.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createModelsApi } from "../src/web/models.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { createUsageApi } from "../src/web/usage.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

const BOB = "bob" as OwnerId;
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await sleep(10);
  assert.ok(done(), "gave up waiting");
}

let tmp: string;
let stub: Server;
let stubCalls: string[];
let servers: Server[];
let clock: number;
let dbs: { close(): void }[];

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-catalog-"));
  stubCalls = [];
  servers = [];
  dbs = [];
  clock = 1_000_000;
  stub = createServer((req, res) => {
    stubCalls.push(req.url!);
    res.writeHead(200, { "Content-Type": "application/json" }).end(fixture("openrouter-models.json"));
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
});
afterEach(async () => {
  for (const s of [...servers, stub]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  for (const db of dbs) db.close();
  rmSync(tmp, { recursive: true, force: true });
});

function fakeCli(name: string, body: string) {
  const path = join(tmp, name);
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
fs.appendFileSync(__filename + ".log", JSON.stringify(argv) + "\\n");
const failing = fs.existsSync(__filename + ".fail");
${body}
`,
  );
  chmodSync(path, 0o755);
  const log = `${path}.log`;
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []);
  return {
    path,
    fail: (on = true) => (on ? writeFileSync(`${path}.fail`, "") : rmSync(`${path}.fail`)),
    calls,
    lists: () => calls().filter((a) => a[0] !== "--version").length,
  };
}

const fakeCodex = (delayMs = 0) =>
  fakeCli(
    "codex",
    `if (argv[0] === "--version") { console.log("codex-cli 0.173.0"); process.exit(0); }
if (failing) { process.stderr.write("boom"); process.exit(1); }
setTimeout(() => process.stdout.write(${JSON.stringify(fixture("codex-models.json"))}), ${delayMs});`,
  );
const fakeClaude = () =>
  fakeCli("claude", `if (argv[0] === "--version") { console.log("2.1.334 (Claude Code)"); process.exit(0); }`);

function build(cli: { codex?: string; claude?: string; timeoutMs?: number; db?: string } = {}) {
  const db = openDb(join(tmp, cli.db ?? "app.db"));
  dbs.push(db);
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const providers = createProviders(db, vault, {
    openRouter: { baseUrl: `http://127.0.0.1:${(stub.address() as AddressInfo).port}` },
    codexCommand: cli.codex,
    claudeCommand: cli.claude,
    probe: { now: () => clock, timeoutMs: cli.timeoutMs },
  });
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const prefs = createModelPrefs(db);
  return { db, vault, providers, bots, prefs, chat: createChat(db, bots, providers) };
}

const addAll = (stack: ReturnType<typeof build>, owner = LOCAL_OWNER) => ({
  openrouter: stack.vault.add(owner, { name: "or", kind: "openrouter", apiKey: "sk-or-v1-TEST-KEY-0123456789" }),
  claude: stack.vault.add(owner, { name: "claude", kind: "claude_cli" }),
  codex: stack.vault.add(owner, { name: "codex", kind: "codex_cli" }),
});

async function serve(stack: ReturnType<typeof build>, owner: OwnerId = LOCAL_OWNER): Promise<string> {
  const server = createWebServer({
    owner,
    auth: noSignIn(stack.db, owner),
    bots: stack.bots,
    chat: stack.chat,
    search: createSearch(stack.db),
    settings: createSettingsApi(stack),
    models: createModelsApi({ vault: stack.vault, providers: stack.providers, prefs: stack.prefs }),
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

async function api(base: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : undefined };
}

const MODEL_KEYS = ["contextLength", "defaultEffort", "defaultShown", "efforts", "id", "listed", "name"];

test("every driver lists its models in one shape: Claude's pinned ids and aliases, all of Codex's, and OpenRouter's", async () => {
  const stack = build({ codex: fakeCodex().path, claude: fakeClaude().path });
  const { claude, codex, openrouter } = addAll(stack);

  const claudeModels = await stack.providers.listModels(LOCAL_OWNER, claude.id);
  assert.deepEqual(claudeModels.map((m) => m.id), ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "opus", "sonnet", "haiku"]);
  assert.deepEqual(claudeModels[3], {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    contextLength: null,
    listed: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: null,
  });

  const codexModels = await stack.providers.listModels(LOCAL_OWNER, codex.id);
  assert.equal(codexModels.length, 14);
  assert.deepEqual(codexModels.filter((m) => !m.listed).map((m) => m.id), ["gpt-daybreak-blue-latest", "gpt-daybreak-red-latest", "codex-auto-review"]);
  assert.deepEqual(codexModels[0], {
    id: "gpt-6.2-sol",
    name: "GPT-6.2-Sol",
    contextLength: 500000,
    listed: true,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "low",
  });
  assert.deepEqual(codexModels.find((m) => m.id === "gpt-5.5")?.efforts, ["low", "medium", "high", "xhigh"]);

  const orModels = await stack.providers.listModels(LOCAL_OWNER, openrouter.id);
  assert.ok(orModels.length > 0 && orModels.every((m) => m.listed && m.efforts.length === 0 && m.defaultEffort === null));
});

test("the catalog answers with the models and the runtime line the same probe learned", async () => {
  const stack = build({ codex: fakeCodex().path, claude: fakeClaude().path });
  const { claude, codex, openrouter } = addAll(stack);

  const c = await stack.providers.catalog(LOCAL_OWNER, codex.id);
  assert.equal(c.models.length, 14);
  assert.deepEqual(c.runtime, { installed: true, version: "codex-cli 0.173.0" });
  assert.deepEqual((await stack.providers.catalog(LOCAL_OWNER, claude.id)).runtime, { installed: true, version: "2.1.334 (Claude Code)" });
  assert.equal((await stack.providers.catalog(LOCAL_OWNER, openrouter.id)).runtime, null, "OpenRouter has no command to probe");
});

test("a CLI that is missing, fails, or does not answer in time is a typed error that still carries what the probe learned", async () => {
  const missing = build({ codex: join(tmp, "nope"), claude: join(tmp, "nope"), db: "missing.db" });
  const a = addAll(missing);
  for (const id of [a.codex.id, a.claude.id]) {
    await assert.rejects(missing.providers.catalog(LOCAL_OWNER, id), (e) => {
      assert.ok(e instanceof CatalogUnavailable);
      assert.deepEqual([e.code, e.runtime], ["not-installed", { installed: false, version: null }]);
      assert.match(e.message, /was not found/);
      return true;
    });
  }

  const codex = fakeCodex();
  codex.fail();
  const failing = build({ codex: codex.path });
  const f = addAll(failing);
  await assert.rejects(failing.providers.catalog(LOCAL_OWNER, f.codex.id), (e) => {
    assert.ok(e instanceof CatalogUnavailable);
    assert.deepEqual([e.code, e.runtime], ["failed", { installed: true, version: "codex-cli 0.173.0" }]);
    assert.match(e.message, /boom/);
    return true;
  });
});

test("a version command that fails leaves the runtime installed with no version, and the list still loads", async () => {
  const stack = build({ codex: fakeCli("codex", `if (argv[0] === "--version") process.exit(2); process.stdout.write(${JSON.stringify(fixture("codex-models.json"))});`).path });
  const { codex } = addAll(stack);
  const c = await stack.providers.catalog(LOCAL_OWNER, codex.id);
  assert.deepEqual(c.runtime, { installed: true, version: null });
  assert.equal(c.models.length, 14);
});

test("two requests that arrive together share one probe", async () => {
  const codex = fakeCodex(300);
  const stack = build({ codex: codex.path });
  const { codex: p } = addAll(stack);
  const [a, b] = await Promise.all([stack.providers.catalog(LOCAL_OWNER, p.id), stack.providers.catalog(LOCAL_OWNER, p.id)]);
  assert.deepEqual(a, b);
  assert.deepEqual(codex.calls().map((c) => c[0]), ["--version", "debug"], "one version call and one list call for both");
});

test("a success is reused for 60 seconds, and ?fresh=1 skips it", async () => {
  const codex = fakeCodex();
  const stack = build({ codex: codex.path });
  const { codex: p } = addAll(stack);

  await stack.providers.catalog(LOCAL_OWNER, p.id);
  clock += 59_000;
  await stack.providers.catalog(LOCAL_OWNER, p.id);
  assert.equal(codex.lists(), 1, "still fresh at 59 seconds");

  await stack.providers.catalog(LOCAL_OWNER, p.id, { fresh: true });
  assert.equal(codex.lists(), 2, "fresh asked again");

  clock += 61_000;
  await stack.providers.catalog(LOCAL_OWNER, p.id);
  assert.equal(codex.lists(), 3, "older than 60 seconds");
});

test("a failure is never cached, and a failed fresh check is not answered later from an older success", async () => {
  const codex = fakeCodex();
  const stack = build({ codex: codex.path });
  const { codex: p } = addAll(stack);

  codex.fail();
  await assert.rejects(stack.providers.catalog(LOCAL_OWNER, p.id), /boom/);
  codex.fail(false);
  assert.equal((await stack.providers.catalog(LOCAL_OWNER, p.id)).models.length, 14, "the next call probes again");

  codex.fail();
  await assert.rejects(stack.providers.catalog(LOCAL_OWNER, p.id, { fresh: true }), /boom/);
  await assert.rejects(stack.providers.catalog(LOCAL_OWNER, p.id), /boom/, "the cached success was discarded when the fresh probe began");
});

test("a fresh request replaces the probe in flight, later requests join it, and the first caller still gets its answer", async () => {
  const codex = fakeCodex(300);
  const stack = build({ codex: codex.path });
  const { codex: p } = addAll(stack);

  const first = stack.providers.catalog(LOCAL_OWNER, p.id);
  await sleep(100);
  const fresh = stack.providers.catalog(LOCAL_OWNER, p.id, { fresh: true });
  const later = stack.providers.catalog(LOCAL_OWNER, p.id);
  const results = await Promise.all([first, fresh, later]);
  assert.ok(results.every((r) => r.models.length === 14));
  assert.equal(codex.lists(), 2, "the first probe and the fresh one; the later request joined the fresh one");
});

test("a probe that a fresh one replaced does not write the cache when it finishes late", async () => {
  const codex = fakeCodex(800);
  const stack = build({ codex: codex.path });
  const { codex: p } = addAll(stack);

  const slow = stack.providers.catalog(LOCAL_OWNER, p.id);
  await until(() => codex.lists() === 1);
  await sleep(50);
  codex.fail();
  await assert.rejects(stack.providers.catalog(LOCAL_OWNER, p.id, { fresh: true }), /boom/);
  assert.equal((await slow).models.length, 14, "the replaced probe still answers its own caller");
  await assert.rejects(stack.providers.catalog(LOCAL_OWNER, p.id), /boom/, "but the failed recheck is not covered by its late success");
});

test("a caller that goes away stops only its own wait", async () => {
  const codex = fakeCodex(300);
  const stack = build({ codex: codex.path });
  const { codex: p } = addAll(stack);

  const gone = new AbortController();
  const leaves = stack.providers.catalog(LOCAL_OWNER, p.id, { signal: gone.signal });
  const stays = stack.providers.catalog(LOCAL_OWNER, p.id);
  await sleep(100);
  gone.abort();
  await assert.rejects(leaves, { name: "AbortError" });
  assert.equal((await stays).models.length, 14);
  assert.equal(codex.lists(), 1);
});

test("a probe that does not answer is cut off by the server's own timeout, not by the caller", async () => {
  const stack = build({ codex: fakeCli("codex", `if (argv[0] === "--version") { console.log("codex-cli 0.173.0"); process.exit(0); } setTimeout(() => {}, 30000);`).path, timeoutMs: 400 });
  const { codex } = addAll(stack);
  const started = Date.now();
  await assert.rejects(stack.providers.catalog(LOCAL_OWNER, codex.id), (e) => {
    assert.ok(e instanceof CatalogUnavailable);
    assert.deepEqual([e.code, e.runtime], ["failed", { installed: true, version: "codex-cli 0.173.0" }], "a timed-out list keeps the version");
    assert.match(e.message, /did not answer within/);
    return true;
  });
  assert.ok(Date.now() - started < 5000);
});

test("a browser that leaves mid-load is not logged as a server error", async () => {
  const stack = build({ codex: fakeCodex(300).path });
  const { codex } = addAll(stack);
  const base = await serve(stack);
  const logged = mock.method(console, "error", () => {});
  try {
    const gone = new AbortController();
    const pending = fetch(`${base}/api/providers/${codex.id}/catalog`, { signal: gone.signal }).catch(() => "aborted");
    await sleep(100);
    gone.abort();
    assert.equal(await pending, "aborted");
    await sleep(400);
    assert.equal(logged.mock.callCount(), 0);
  } finally {
    logged.mock.restore();
  }
});

test("a CLI that ignores the stop signal does not hold the answer past the timeout", async () => {
  const stubborn = fakeCli(
    "codex",
    `if (argv[0] === "--version") { console.log("codex-cli 0.173.0"); process.exit(0); }
process.on("SIGTERM", () => {});
setTimeout(() => {}, 30000);`,
  );
  const stack = build({ codex: stubborn.path, timeoutMs: 300 });
  const { codex } = addAll(stack);
  const started = Date.now();
  await assert.rejects(stack.providers.catalog(LOCAL_OWNER, codex.id), /did not answer within/);
  assert.ok(Date.now() - started < 2000, `answered after ${Date.now() - started} ms`);
});

test("OpenRouter has no probe: nothing is cached and fresh changes nothing", async () => {
  const stack = build();
  const { openrouter } = addAll(stack);
  await stack.providers.catalog(LOCAL_OWNER, openrouter.id);
  await stack.providers.catalog(LOCAL_OWNER, openrouter.id);
  await stack.providers.catalog(LOCAL_OWNER, openrouter.id, { fresh: true });
  assert.equal(stubCalls.filter((u) => u === "/models").length, 3);
});

test("GET catalog returns every model with its own flag and what shows, GET models only what shows, and hiding one changes both", async () => {
  const stack = build({ codex: fakeCodex().path });
  const { codex } = addAll(stack);
  const base = await serve(stack);

  const first = await api(base, "GET", `/api/providers/${codex.id}/catalog`);
  assert.equal(first.status, 200);
  const { models, prefs, shown, total, runtime } = first.json;
  assert.deepEqual([models.length, shown, total, prefs], [14, 11, 14, null]);
  assert.deepEqual(runtime, { installed: true, version: "codex-cli 0.173.0" });
  assert.deepEqual(Object.keys(models[0]).sort(), [...MODEL_KEYS, "shown"].sort());
  const hidden = models.filter((m: any) => !m.listed);
  assert.deepEqual(hidden.map((m: any) => [m.id, m.defaultShown, m.shown]), [["gpt-daybreak-blue-latest", false, false], ["gpt-daybreak-red-latest", false, false], ["codex-auto-review", false, false]]);

  const list = (await api(base, "GET", `/api/providers/${codex.id}/models`)).json;
  assert.equal(list.length, 11);
  assert.deepEqual(Object.keys(list[0]).sort(), MODEL_KEYS);

  const hide = await api(base, "PUT", `/api/providers/${codex.id}/visibility`, { model: "gpt-5.5", shown: false });
  assert.deepEqual([hide.status, hide.json], [200, { prefs: { base: "default", over: { "gpt-5.5": false } } }]);
  const after = (await api(base, "GET", `/api/providers/${codex.id}/catalog`)).json;
  assert.deepEqual([after.shown, after.total, after.models.find((m: any) => m.id === "gpt-5.5")], [10, 14, { ...models.find((m: any) => m.id === "gpt-5.5"), shown: false }], "still in the catalog, no longer shown, and its own flag is untouched");
  assert.deepEqual(after.prefs, { base: "default", over: { "gpt-5.5": false } });
  assert.ok(!(await api(base, "GET", `/api/providers/${codex.id}/models`)).json.some((m: any) => m.id === "gpt-5.5"));

  const on = await api(base, "PUT", `/api/providers/${codex.id}/visibility`, { model: "codex-auto-review", shown: true });
  assert.equal(on.status, 200);
  assert.ok((await api(base, "GET", `/api/providers/${codex.id}/models`)).json.some((m: any) => m.id === "codex-auto-review"), "a model the CLI hides can be switched on");

  const reset = await api(base, "DELETE", `/api/providers/${codex.id}/visibility`);
  assert.deepEqual([reset.status, reset.json], [200, { prefs: null }]);
  assert.equal((await api(base, "GET", `/api/providers/${codex.id}/catalog`)).json.shown, 11);
});

test("Hide all empties the list and also covers models added later, and switching one on or off under it keeps the base", async () => {
  const stack = build({ codex: fakeCodex().path });
  const { codex } = addAll(stack);
  const base = await serve(stack);
  const visibility = (body: unknown) => api(base, "PUT", `/api/providers/${codex.id}/visibility`, body);

  assert.deepEqual((await visibility({ base: "none" })).json, { prefs: { base: "none", over: {} } });
  assert.deepEqual((await api(base, "GET", `/api/providers/${codex.id}/models`)).json, []);
  assert.deepEqual((await api(base, "GET", `/api/providers/${codex.id}/catalog`)).json.shown, 0);

  assert.deepEqual((await visibility({ model: "gpt-5.5", shown: true })).json, { prefs: { base: "none", over: { "gpt-5.5": true } } });
  assert.deepEqual((await api(base, "GET", `/api/providers/${codex.id}/models`)).json.map((m: any) => m.id), ["gpt-5.5"]);
  assert.deepEqual((await visibility({ model: "gpt-5.5", shown: false })).json, { prefs: { base: "none", over: {} } });
});

test("visibility input is checked, and only the owner's own providers can be read or changed", async () => {
  const stack = build({ codex: fakeCodex().path });
  const { codex } = addAll(stack);
  const base = await serve(stack);
  const put = (body: unknown) => api(base, "PUT", `/api/providers/${codex.id}/visibility`, body);

  for (const [body, message] of [
    [{ base: "none", model: "a", shown: true }, /either a base or one model, not both/i],
    [{ model: "a", shown: "yes" }, /visibility must be true or false/i],
    [{ model: "a" }, /visibility must be true or false/i],
    [{ model: "x".repeat(201), shown: true }, /at most 200 characters/i],
    [{ model: "", shown: true }, /model ID is required/i],
    [{ base: "everything" }, /base must be "none"/i],
    [{}, /send a base or a model/i],
    [[], /send a JSON object/],
  ] as const) {
    const r = await put(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, message);
  }
  assert.equal((await api(base, "GET", `/api/providers/${codex.id}/catalog`)).json.prefs, null, "nothing was saved");
  assert.equal((await put({ model: "x".repeat(200), shown: true })).status, 200, "200 characters is the limit");

  const missing = "00000000-0000-0000-0000-000000000000";
  const bob = await serve(stack, BOB);
  for (const [method, path, body] of [
    ["GET", `/api/providers/${missing}/catalog`, undefined],
    ["GET", `/api/providers/${missing}/models`, undefined],
    ["PUT", `/api/providers/${missing}/visibility`, { base: "none" }],
    ["DELETE", `/api/providers/${missing}/visibility`, undefined],
    ["GET", `/api/providers/${codex.id}/catalog`, undefined],
    ["GET", `/api/providers/${codex.id}/models`, undefined],
    ["PUT", `/api/providers/${codex.id}/visibility`, { base: "none" }],
    ["DELETE", `/api/providers/${codex.id}/visibility`, undefined],
  ] as const) {
    const r = await api(path.includes(missing) ? base : bob, method, path, body);
    assert.equal(r.status, 404, `${method} ${path}`);
  }
  assert.notEqual((await api(base, "GET", `/api/providers/${codex.id}/catalog`)).json.prefs, null, "Bob's attempts changed nothing");
});

test("a probe failure answers 502 with a code, the runtime it learned, and the saved choices, so the page can still show them", async () => {
  const codex = fakeCodex();
  const stack = build({ codex: codex.path, claude: join(tmp, "nope"), timeoutMs: 400 });
  const { codex: p, claude } = addAll(stack);
  const base = await serve(stack);
  await api(base, "PUT", `/api/providers/${p.id}/visibility`, { model: "gpt-5.5", shown: false });
  const saved = { base: "default", over: { "gpt-5.5": false } };

  codex.fail();
  for (const kind of ["catalog", "models"]) {
    const failed = await api(base, "GET", `/api/providers/${p.id}/${kind}?fresh=1`);
    assert.equal(failed.status, 502);
    assert.deepEqual([failed.json.code, failed.json.runtime, failed.json.prefs], ["failed", { installed: true, version: "codex-cli 0.173.0" }, saved]);
    assert.match(failed.json.error, /boom/);
  }

  const gone = await api(base, "GET", `/api/providers/${claude.id}/catalog`);
  assert.deepEqual([gone.status, gone.json.code, gone.json.runtime, gone.json.prefs], [502, "not-installed", { installed: false, version: null }, null]);
});

test("?fresh=1 on a request starts a new probe, and a plain one uses the cache", async () => {
  const codex = fakeCodex();
  const stack = build({ codex: codex.path });
  const { codex: p } = addAll(stack);
  const base = await serve(stack);
  await api(base, "GET", `/api/providers/${p.id}/catalog`);
  await api(base, "GET", `/api/providers/${p.id}/models`);
  assert.equal(codex.lists(), 1);
  await api(base, "GET", `/api/providers/${p.id}/catalog?fresh=1`);
  await api(base, "GET", `/api/providers/${p.id}/models?fresh=1`);
  assert.equal(codex.lists(), 3);
});

test("a model that is in no list, or that the CLI hides or the person turned off, still saves on a bot", async () => {
  const codex = fakeCodex();
  const stack = build({ codex: codex.path });
  const { codex: p } = addAll(stack);
  const base = await serve(stack);
  await api(base, "PUT", `/api/providers/${p.id}/visibility`, { base: "none" });

  for (const model of ["codex-auto-review", "gpt-5.5", "gpt-9-typed-by-hand"]) {
    const bot = await api(base, "POST", "/api/bots", { name: `On ${model}`, providerId: p.id, model });
    assert.deepEqual([bot.status, bot.json.model], [201, model]);
  }
});
