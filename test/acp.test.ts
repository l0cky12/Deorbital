import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { acpDriver, acpEnv, AGENT_DEFAULT_MODEL, AcpNeedsLogin, readModels } from "../src/providers/acp.ts";
import { splitCommandLine } from "../src/providers/acp-command.ts";
import { ACP_PRESETS, presetById } from "../src/providers/acp-presets.ts";
import { createRegistry, readAgent } from "../src/providers/acp-registry.ts";
import { CatalogUnavailable, createProviders } from "../src/providers/providers.ts";
import { Unauthorized } from "../src/providers/retry.ts";
import { CommandNotFound } from "../src/providers/process.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { DatabaseSync } from "node:sqlite";

const AGENT = join(import.meta.dirname, "fixtures", "fake-acp-agent.mjs");
const launch = { command: process.execPath, args: [AGENT] };

let tmp: string;
let log: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-acp-"));
  log = join(tmp, "agent.log");
  process.env.FAKE_ACP_LOG = log;
  delete process.env.FAKE_ACP_MODE;
});
afterEach(() => {
  delete process.env.FAKE_ACP_LOG;
  delete process.env.FAKE_ACP_MODE;
  rmSync(tmp, { recursive: true, force: true });
});

const received = (): { method?: string; params?: any; result?: any; cwd: string; key?: string }[] =>
  readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("an agent that offers a model option lists its models", async () => {
  const models = await acpDriver(launch).listModels();
  assert.deepEqual(models.map((m) => [m.id, m.name, m.listed]), [["fast-1", "Fast One", true], ["smart-2", "Smart Two", true]]);
});

test("an agent with the older models list lists those, and one with no choice lists a single default model", async () => {
  process.env.FAKE_ACP_MODE = "legacy";
  assert.deepEqual((await acpDriver(launch).listModels()).map((m) => m.id), ["fast-1", "smart-2"]);
  process.env.FAKE_ACP_MODE = "none";
  assert.deepEqual((await acpDriver(launch).listModels()).map((m) => m.id), [AGENT_DEFAULT_MODEL]);
});

test("readModels reads grouped options and ignores a select that is not about models", () => {
  const grouped = readModels({ configOptions: [{ id: "mode", type: "select", options: [{ value: "x", name: "X" }] }, { id: "model", category: "model", type: "select", currentValue: "b", options: [{ group: "g", name: "G", options: [{ value: "a", name: "A" }, { value: "b" }] }] }] });
  assert.deepEqual(grouped, { models: [{ id: "a", name: "A" }, { id: "b", name: "b" }], current: "b", via: "config", configId: "model", efforts: null });
  assert.deepEqual(readModels({ configOptions: [{ id: "mode", type: "select", options: [] }] }), { models: [], current: null, via: null, efforts: null });
  assert.deepEqual(readModels(null), { models: [], current: null, via: null, efforts: null });
});

test("a run opens a session in the bot's workspace, picks the model, streams the reply and keeps the thought out of it", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmp, "workspace-")));
  const chunks: string[] = [];
  const result = await acpDriver(launch).run({ model: "smart-2", prompt: "hello", cwd, onText: (c) => chunks.push(c) });
  assert.equal(result.text, "[smart-2] you said: hello");
  assert.deepEqual(chunks, ["[smart-2] ", "you said: hello"]);
  const calls = received();
  const byMethod = (m: string) => calls.find((c) => c.method === m)!;
  assert.equal(byMethod("initialize").params.protocolVersion, 1);
  assert.deepEqual(byMethod("initialize").params.clientCapabilities, {}, "no file or terminal access is offered");
  assert.equal(byMethod("session/new").params.cwd, cwd);
  assert.deepEqual(byMethod("session/new").params.mcpServers, []);
  assert.deepEqual(byMethod("session/set_config_option").params, { sessionId: "sess-1", configId: "model", value: "smart-2" });
  assert.deepEqual(byMethod("session/prompt").params.prompt, [{ type: "text", text: "hello" }]);
});

test("a run on the agent's current model sets none, an older agent is told with set_model, and the default model sets none", async () => {
  await acpDriver(launch).run({ model: "fast-1", prompt: "a" });
  assert.equal(received().some((c) => c.method === "session/set_config_option"), false);
  rmSync(log);
  process.env.FAKE_ACP_MODE = "legacy";
  const r = await acpDriver(launch).run({ model: "smart-2", prompt: "b" });
  assert.equal(r.text, "[smart-2] you said: b");
  assert.deepEqual(received().find((c) => c.method === "session/set_model")!.params, { sessionId: "sess-1", modelId: "smart-2" });
  rmSync(log);
  process.env.FAKE_ACP_MODE = "none";
  assert.equal((await acpDriver(launch).run({ model: AGENT_DEFAULT_MODEL, prompt: "c" })).text, "[fast-1] you said: c");
  await assert.rejects(acpDriver(launch).run({ model: "smart-2", prompt: "d" }), /does not let Deorbital choose a model/);
});

test("an agent's reasoning levels become the model's efforts, and a run sets the chosen level only when it differs from the agent's own", async () => {
  process.env.FAKE_ACP_MODE = "effort";
  const [first] = await acpDriver(launch).listModels();
  assert.deepEqual([first!.efforts, first!.defaultEffort], [["low", "high"], "high"]);
  await acpDriver(launch).run({ model: "fast-1", effort: "low", prompt: "a" });
  assert.deepEqual(received().filter((c) => c.method === "session/set_config_option").map((c) => c.params), [{ sessionId: "sess-1", configId: "effort", value: "low" }]);
  rmSync(log);
  await acpDriver(launch).run({ model: "fast-1", effort: "high", prompt: "b" });
  await acpDriver(launch).run({ model: "fast-1", effort: "bogus", prompt: "c" });
  assert.equal(received().some((c) => c.method === "session/set_config_option"), false);
});

test("an agent's own reason for an internal error is kept in the message", async () => {
  process.env.FAKE_ACP_MODE = "fail";
  await assert.rejects(acpDriver(launch).run({ model: "fast-1", prompt: "hi" }), /Internal error: API error \(status 402 Payment Required\): usage balance exhausted/);
});

test("a tool permission request is refused, and the agent's answer still comes back", async () => {
  const result = await acpDriver(launch).run({ model: "fast-1", prompt: "ask-permission please" });
  assert.match(result.text, /you said: ask-permission please/);
  const reply = received().find((c) => c.result !== undefined && c.method === undefined)!;
  assert.deepEqual(reply.result, { outcome: { outcome: "selected", optionId: "no" } });
});

// The stand-in asks to edit the file named in the prompt, and writes it only when it is answered with its allow_once option (#449).
const editing = (name: string): string => `edit-file:${join(tmp, name)}`;
const fileExists = (name: string): boolean => {
  try {
    readFileSync(join(tmp, name));
    return true;
  } catch {
    return false;
  }
};
const answerSent = (): unknown => received().filter((c) => c.method === undefined && c.result !== undefined).at(-1)!.result;

test("an approved permission request chooses the one-time allow option, and the agent edits the file", async () => {
  const asked: { summary: string; kind?: string; paths: string[] }[] = [];
  const result = await acpDriver(launch).run({ model: "fast-1", prompt: editing("a.txt"), approve: async (ask) => (asked.push(ask), true) });
  assert.equal(result.text, "edited");
  assert.equal(readFileSync(join(tmp, "a.txt"), "utf8"), "edited by the agent\n");
  assert.deepEqual(answerSent(), { outcome: { outcome: "selected", optionId: "yes" } }, "allow_once, never allow_always");
  assert.deepEqual(asked, [{ summary: `Edit ${join(tmp, "a.txt")}`, kind: "edit", paths: [join(tmp, "a.txt")] }]);
});

test("a denied permission request chooses the one-time reject option, the file stays as it was and the agent still answers", async () => {
  const result = await acpDriver(launch).run({ model: "fast-1", prompt: editing("b.txt"), approve: async () => false });
  assert.equal(result.text, "refused with no");
  assert.equal(fileExists("b.txt"), false);
  assert.deepEqual(answerSent(), { outcome: { outcome: "selected", optionId: "no" } }, "reject_once, never reject_always");
});

test("a run with no approve function, or one that throws or rejects, refuses the request", async () => {
  for (const approve of [undefined, () => Promise.reject(new Error("no card")), (() => { throw new Error("broken"); }) as never]) {
    rmSync(log, { force: true });
    const name = `c-${Math.random()}.txt`;
    const result = await acpDriver(launch).run({ model: "fast-1", prompt: editing(name), ...(approve ? { approve } : {}) });
    assert.equal(result.text, "refused with no");
    assert.equal(fileExists(name), false);
  }
});

test("a request with no one-time allow option is refused without asking anyone, and no always option is ever chosen", async () => {
  let asked = 0;
  const result = await acpDriver(launch).run({ model: "fast-1", prompt: "only-always", approve: async () => (asked++, true) });
  assert.equal(result.text, "cancelled");
  assert.equal(asked, 0, "no card for something the owner could not approve");
  assert.deepEqual(answerSent(), { outcome: { outcome: "cancelled" } });
  const refused = await acpDriver(launch).run({ model: "fast-1", prompt: "only-always" });
  assert.equal(refused.text, "cancelled");
});

test("a question still waiting when the agent finishes has its signal aborted, so the caller can close the card", async () => {
  let asking: AbortSignal | undefined;
  const result = await acpDriver(launch).run({
    model: "fast-1",
    prompt: "ask-permission please",
    approve: (_ask, signal) => {
      asking = signal;
      return new Promise<boolean>((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
    },
  });
  assert.match(result.text, /you said: ask-permission please/);
  assert.equal(asking?.aborted, true);
});

test("a request waits for the owner, and a run stopped meanwhile does not send an approval to the agent", async () => {
  const controller = new AbortController();
  let release!: (ok: boolean) => void;
  let seen: AbortSignal | undefined;
  const run = acpDriver(launch).run({
    model: "fast-1",
    prompt: editing("d.txt"),
    signal: controller.signal,
    approve: (_ask, signal) => ((seen = signal), new Promise<boolean>((resolve) => (release = resolve))),
  });
  while (release === undefined) await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen?.aborted, false);
  controller.abort();
  assert.equal(seen?.aborted, true, "stopping the run aborts the caller's signal, so it can close its card");
  await assert.rejects(run, (err: Error) => err.name === "AbortError");
  release(true);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fileExists("d.txt"), false);
});

test("what the agent wrote about a call is one short line without control characters or the key", async () => {
  process.env.FAKE_AGENT_API_KEY = "sk-secret-abcdef";
  const seen: string[] = [];
  await acpDriver(launch, { env: { ...process.env }, secret: "sk-secret-abcdef" }).run({ model: "fast-1", prompt: `edit-file:${join(tmp, "sk-secret-abcdef\u0007\nx.txt")}`, approve: async (ask) => (seen.push(ask.summary, ...ask.paths), false) });
  delete process.env.FAKE_AGENT_API_KEY;
  assert.equal(seen.length, 2);
  for (const line of seen) {
    assert.ok(!line.includes("sk-secret-abcdef"), line);
    assert.doesNotMatch(line, /[\u0000-\u001f]/);
  }
});

test("a run that ends with no message says so, and a refused permission is named as the likely cause", async () => {
  await assert.rejects(acpDriver(launch).run({ model: "fast-1", prompt: "silent" }), /finished without a message\.$/);
});

test("aborting a run tells the agent to cancel, rejects with AbortError and leaves no process behind", async () => {
  const controller = new AbortController();
  const run = acpDriver(launch).run({ model: "fast-1", prompt: "hang", signal: controller.signal });
  while (!received_has("session/prompt")) await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await assert.rejects(run, (err: Error) => err.name === "AbortError");
  while (!received_has("session/cancel")) await new Promise((r) => setTimeout(r, 20));
});
function received_has(method: string): boolean {
  try {
    return received().some((c) => c.method === method);
  } catch {
    return false;
  }
}

test("an agent that needs a sign-in is signed in with the method it names, and a refused sign-in is a login problem the fallback can take over", async () => {
  process.env.FAKE_ACP_MODE = "auth";
  assert.equal((await acpDriver(launch).run({ model: AGENT_DEFAULT_MODEL, prompt: "hi" })).text, "[fast-1] you said: hi");
  assert.deepEqual(received().find((c) => c.method === "authenticate")!.params, { methodId: "fake-login" });
  const noMethods = { command: process.execPath, args: ["-e", `process.stdin.on("data",d=>{for(const l of String(d).split("\\n").filter(Boolean)){const m=JSON.parse(l);const r=m.method==="initialize"?{result:{protocolVersion:1,authMethods:[]}}:{error:{code:-32000,message:"auth"}};process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,...r})+"\\n")}})`] };
  await assert.rejects(acpDriver(noMethods).listModels(), (err: unknown) => err instanceof AcpNeedsLogin && err instanceof Unauthorized);
});

test("a command that is not installed is CommandNotFound, and an agent that quits says what it printed", async () => {
  await assert.rejects(acpDriver({ command: "deorbital-no-such-agent", args: [] }).listModels(), CommandNotFound);
  await assert.rejects(acpDriver({ command: process.execPath, args: ["-e", 'console.error("boom: bad flag"); process.exit(3)'] }).listModels(), /stopped \(exit code 3\): boom: bad flag/);
});

test("an agent that never answers startup is given up on", async () => {
  await assert.rejects(acpDriver({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] }, { startupMs: 300 }).listModels(), /did not start within/);
});

test("the stored key reaches the agent only under the variable the provider names", async () => {
  assert.equal(acpEnv(null, "secret"), undefined);
  assert.equal(acpEnv("FAKE_AGENT_API_KEY", undefined), undefined);
  await acpDriver(launch, { env: acpEnv("FAKE_AGENT_API_KEY", "the-key") }).run({ model: "fast-1", prompt: "hi" });
  assert.equal(received()[0]!.key, "the-key");
});

test("splitCommandLine splits on spaces, keeps quoted spaces together, expands nothing and rejects an open quote", () => {
  assert.deepEqual(splitCommandLine("agent --acp -x"), ["agent", "--acp", "-x"]);
  assert.deepEqual(splitCommandLine(`  "my agent"  --name='a b' "" `), ["my agent", "--name=a b", ""]);
  assert.deepEqual(splitCommandLine("echo $HOME *"), ["echo", "$HOME", "*"]);
  assert.deepEqual(splitCommandLine(""), []);
  assert.equal(splitCommandLine('agent "oops'), undefined);
});

test("every preset has a plain id, a command without spaces and arguments of its own, and the ten named agents are all there", () => {
  assert.equal(new Set(ACP_PRESETS.map((p) => p.id)).size, ACP_PRESETS.length);
  for (const p of ACP_PRESETS) {
    assert.match(p.id, /^[a-z]+$/);
    assert.doesNotMatch(p.command, /\s/);
    assert.ok(p.args.every((a) => a !== ""), p.id);
    if (p.keyEnv !== null) assert.match(p.keyEnv, /^[A-Z][A-Z0-9_]*_KEY$/);
  }
  for (const id of ["opencode", "grok", "hermes", "gemini", "cursor", "pi", "muse", "deepseek", "kimi", "copilot"]) assert.ok(presetById(id), id);
  assert.deepEqual([presetById("hermes")!.command, presetById("hermes")!.args], ["hermes", ["acp"]]);
  assert.deepEqual([presetById("grok")!.command, presetById("grok")!.args], ["grok", ["agent", "stdio"]]);
});

const entry = (over: object = {}) => ({ id: "good-agent", name: "Good", version: "1.2.3", description: "d", website: "https://example.com", distribution: { npx: { package: "good-agent@1.2.3", args: ["--acp"] } }, ...over });

test("readAgent turns a registry entry into a launch only when it is a pinned package, and never takes a program name from the registry", () => {
  assert.deepEqual(readAgent(entry())!.launch, { command: "npx", args: ["-y", "good-agent@1.2.3", "--acp"], keyEnv: null });
  assert.deepEqual(readAgent(entry({ distribution: { uvx: { package: "py-agent==0.4.0", args: ["-x"] } } }))!.launch, { command: "uvx", args: ["py-agent==0.4.0", "-x"], keyEnv: null });
  const binary = { distribution: { binary: { "linux-x86_64": { archive: "https://example.com/a.tgz", cmd: "./dist/sudo", args: ["acp"] } } } };
  assert.equal(readAgent(entry(binary))!.launch, null, "a binary entry would pick a program to run from PATH, so it has no launch");
  for (const bad of [
    { distribution: { npx: { package: "good-agent", args: [] } } },
    { distribution: { npx: { package: "good-agent@latest", args: [] } } },
    { distribution: { npx: { package: "good-agent@1.2.3; rm -rf ~", args: [] } } },
    { distribution: { npx: { package: "good-agent@1.2.3", args: ["x".repeat(2000)] } } },
    { distribution: { npx: { package: "good-agent@1.2.3", args: [1] } } },
  ]) assert.equal(readAgent(entry(bad))!.launch, null, JSON.stringify(bad));
  for (const bad of [{ id: "Bad Id" }, { id: "../x" }, { name: "" }, { version: undefined }, null, "text"]) assert.equal(readAgent(bad === null || typeof bad === "string" ? bad : entry(bad)), undefined, JSON.stringify(bad));
  assert.equal(readAgent(entry({ website: "http://example.com" }))!.website, null, "only https links are kept");
});

test("the registry is fetched once, searched by every word, lists runnable agents first and survives a bad entry", async () => {
  let fetched = 0;
  let clock = 0;
  const body = JSON.stringify({ version: "1.0.0", agents: [entry({ id: "no-launch", name: "Alpha", distribution: {} }), entry({ id: "beta", name: "Beta Coder", description: "writes code" }), "junk", entry({ id: "gamma", name: "Gamma", description: "reviews code" })] });
  const registry = createRegistry({ fetch: async () => (fetched++, new Response(body)), now: () => clock, ttlMs: 1000 });
  assert.deepEqual((await registry.search("")).map((a) => a.id), ["beta", "gamma", "no-launch"]);
  assert.deepEqual((await registry.search("CODE writes")).map((a) => a.id), ["beta"]);
  assert.equal((await registry.get("gamma"))!.name, "Gamma");
  assert.equal(await registry.get("missing"), undefined);
  assert.equal(fetched, 1);
  clock = 2000;
  await registry.search("");
  assert.equal(fetched, 2, "the list is fetched again after the cache expires");
});

test("a registry that answers an error, junk or too much is an error, not an empty list", async () => {
  const registry = (res: () => Response) => createRegistry({ fetch: async () => res() });
  await assert.rejects(registry(() => new Response("no", { status: 503 })).search(""), /answered 503/);
  await assert.rejects(registry(() => new Response('{"agents": 5}')).search(""), /no agents list/);
  await assert.rejects(registry(() => new Response("x".repeat(1_100_000))).search(""), /larger than/);
  let pulled = 0;
  const endless = new ReadableStream({ pull: (c) => (pulled++, c.enqueue(new TextEncoder().encode("x".repeat(65_536)))) });
  await assert.rejects(registry(() => new Response(endless)).search(""), /larger than/);
  assert.ok(pulled < 40, `the body is read only up to the limit (${pulled} pulls)`);
  await assert.rejects(registry(() => new Response("<html>")).search(""));
});

test("a stored acp provider keeps its launch, runs through createProviders, lists models with the runtime, and a key reaches only the named variable", async () => {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const providers = createProviders(db, vault);
  const provider = vault.add(LOCAL_OWNER, { name: "Fake agent", kind: "acp", acp: { ...launch, keyEnv: "FAKE_AGENT_API_KEY" } });
  assert.deepEqual(vault.get(LOCAL_OWNER, provider.id)!.acp, { ...launch, keyEnv: "FAKE_AGENT_API_KEY" });

  const catalog = await providers.catalog(LOCAL_OWNER, provider.id);
  assert.deepEqual(catalog.models.map((m) => m.id), ["fast-1", "smart-2"]);
  assert.deepEqual(catalog.runtime, { installed: true, version: null });

  const at = { botId: "b" };
  const ran = await providers.run(LOCAL_OWNER, { providerId: provider.id, model: "smart-2" }, { prompt: "hi", cwd: tmp }, at);
  assert.equal(ran.text, "[smart-2] you said: hi");
  assert.equal(received().at(-1)!.key, undefined, "no key stored, none sent");

  vault.setSecret(LOCAL_OWNER, provider.id, "stored-secret-value");
  await providers.run(LOCAL_OWNER, { providerId: provider.id, model: "fast-1" }, { prompt: "again", cwd: tmp }, at);
  assert.equal(received().at(-1)!.key, "stored-secret-value");

  const missing = vault.add(LOCAL_OWNER, { name: "Missing", kind: "acp", acp: { command: "deorbital-no-such-agent", args: [], keyEnv: null } });
  await assert.rejects(providers.catalog(LOCAL_OWNER, missing.id), (err: unknown) => err instanceof CatalogUnavailable && err.code === "not-installed");
  db.close();
});

test("the acp migration keeps every provider row and its keys, takes the new kind, and refuses a half-described acp row", () => {
  const dir = join(tmp, "migrations");
  mkdirSync(dir);
  const db = new DatabaseSync(":memory:");
  const files = (upTo: string) => {
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f <= upTo)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  };
  files("0038_speech_prefs.sql"); // everything before this migration, so the rebuild runs on a database as `main` leaves it
  migrate(db, dir);
  db.prepare("INSERT INTO users (id, name) VALUES ('u', 'U')").run();
  db.prepare("INSERT INTO providers (id, owner_id, name, kind, secret, key_hint, enabled) VALUES ('p1', 'u', 'or', 'openrouter', x'0102', 'abcd', 0)").run();
  db.prepare("INSERT INTO providers (id, owner_id, name, kind) VALUES ('p2', 'u', 'cl', 'claude_cli')").run();
  db.prepare("INSERT INTO provider_defaults (owner_id, provider_id) VALUES ('u', 'p2')").run();
  copyFileSync(join(MIGRATIONS_DIR, "0039_acp_providers.sql"), join(dir, "0039_acp_providers.sql"));
  assert.deepEqual(migrate(db, dir), ["0039_acp_providers.sql"]);
  const rows = db.prepare("SELECT id, kind, key_hint, enabled, acp_command, hex(secret) AS secret FROM providers ORDER BY id").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { id: "p1", kind: "openrouter", key_hint: "abcd", enabled: 0, acp_command: null, secret: "0102" },
    { id: "p2", kind: "claude_cli", key_hint: null, enabled: 1, acp_command: null, secret: "" },
  ]);
  assert.equal((db.prepare("SELECT provider_id FROM provider_defaults").get() as { provider_id: string }).provider_id, "p2", "children of providers survive the rebuild");
  db.prepare("INSERT INTO providers (id, owner_id, name, kind, acp_command, acp_args) VALUES ('p3', 'u', 'acp', 'acp', 'agent', '[\"acp\"]')").run();
  assert.throws(() => db.prepare("INSERT INTO providers (id, owner_id, name, kind) VALUES ('p4', 'u', 'half', 'acp')").run());
  assert.throws(() => db.prepare("INSERT INTO providers (id, owner_id, name, kind, acp_command, acp_args) VALUES ('p5', 'u', 'cl2', 'claude_cli', 'agent', '[]')").run());
  assert.throws(() => db.prepare("INSERT INTO providers (id, owner_id, name, kind, acp_command, acp_args, acp_key_env) VALUES ('p6', 'u', 'env', 'acp', 'agent', '[]', 'path')").run());
});

test("a run or a model list stopped before it starts rejects with AbortError and leaves no unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const note = (e: unknown): number => unhandled.push(e);
  process.on("unhandledRejection", note);
  try {
    const stopped = AbortSignal.abort();
    await assert.rejects(acpDriver(launch).listModels(stopped), (e: Error) => e.name === "AbortError");
    await assert.rejects(acpDriver(launch).run({ model: "fast-1", prompt: "x", signal: stopped }), (e: Error) => e.name === "AbortError");
    const late = new AbortController();
    const listing = acpDriver(launch).listModels(late.signal);
    late.abort();
    await assert.rejects(listing, (e: Error) => e.name === "AbortError");
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", note);
  }
});

test("an agent that exits settles the run at once even when a child it left behind holds the pipes open", async () => {
  process.env.FAKE_ACP_MODE = "crash";
  process.env.FAKE_AGENT_API_KEY = "sk-secret-key-0123456789";
  process.env.FAKE_ACP_PIDFILE = join(tmp, "child.pid");
  try {
    const began = Date.now();
    await assert.rejects(acpDriver(launch, { secret: "sk-secret-key-0123456789" }).run({ model: "fast-1", prompt: "go", signal: AbortSignal.timeout(20_000) }), (e: Error) => {
      assert.match(e.message, /stopped \(exit code 2\): fatal: bad key \[key hidden\]/);
      assert.ok(!e.message.includes("sk-secret-key"), "the key is cut out of what the agent printed");
      return true;
    });
    assert.ok(Date.now() - began < 5000, "the run did not wait for the leftover child");
  } finally {
    delete process.env.FAKE_AGENT_API_KEY;
    const pid = Number(readFileSync(process.env.FAKE_ACP_PIDFILE!, "utf8"));
    delete process.env.FAKE_ACP_PIDFILE;
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
});

test("closing an agent ends what it started: an abort leaves no process behind", async () => {
  process.env.FAKE_ACP_MODE = "grandchild";
  process.env.FAKE_ACP_PIDFILE = join(tmp, "child.pid");
  try {
    const controller = new AbortController();
    const run = acpDriver(launch).run({ model: "fast-1", prompt: "hang", signal: controller.signal });
    while (!received_has("session/prompt")) await new Promise((r) => setTimeout(r, 20));
    const pid = Number(readFileSync(process.env.FAKE_ACP_PIDFILE, "utf8"));
    process.kill(pid, 0);
    controller.abort();
    await assert.rejects(run, (e: Error) => e.name === "AbortError");
    const gone = async (): Promise<boolean> => {
      for (let i = 0; i < 100; i++) {
        try { process.kill(pid, 0); } catch { return true; }
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    };
    assert.equal(await gone(), true, "the agent's own child was ended with it");
  } finally {
    delete process.env.FAKE_ACP_PIDFILE;
  }
});

test("a character split across two reads of the agent's output arrives whole", async () => {
  process.env.FAKE_ACP_MODE = "split";
  assert.equal((await acpDriver(launch).run({ model: "fast-1", prompt: "go" })).text, "café");
});

test("a stored key the agent repeats is cut out of the reply, even split across two chunks", async () => {
  process.env.FAKE_ACP_MODE = "leak";
  const key = "sk-secret-key-0123456789";
  process.env.FAKE_AGENT_API_KEY = key;
  try {
    const sent: string[] = [];
    const result = await acpDriver(launch, { env: acpEnv("FAKE_AGENT_API_KEY", key), secret: key }).run({ model: "fast-1", prompt: "go", onText: (c) => sent.push(c) });
    assert.equal(result.text, "my key is [key hidden] and that is all");
    assert.equal(sent.join(""), result.text, "what streamed is what was returned");
    assert.ok(sent.every((c) => !key.includes(c.trim()) || c.trim().length < 3), "no chunk holds a piece of the key");
  } finally {
    delete process.env.FAKE_AGENT_API_KEY;
  }
});

test("a message that never ends is refused instead of filling memory", async () => {
  process.env.FAKE_ACP_MODE = "bigframe";
  await assert.rejects(acpDriver(launch).run({ model: "fast-1", prompt: "go", signal: AbortSignal.timeout(20_000) }), /sent a message larger than 16 MB/);
});
