import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createModelPrefs } from "../src/providers/model-prefs.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSearch } from "../src/search/search.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createModelsApi } from "../src/web/models.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

let tmp: string;
let servers: Server[];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-effort-"));
  servers = [];
});
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  rmSync(tmp, { recursive: true, force: true });
});

/** A stand-in CLI that logs its arguments to `<script>.log`, then answers. */
function fakeCli(name: string, body: string): { path: string; calls: () => string[][] } {
  const path = join(tmp, name);
  writeFileSync(path, `#!/usr/bin/env node\nconst fs = require("node:fs");\nconst argv = process.argv.slice(2);\nfs.appendFileSync(__filename + ".log", JSON.stringify(argv) + "\\n");\n${body}\n`);
  chmodSync(path, 0o755);
  const log = `${path}.log`;
  return { path, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}

const HELP = "  --effort <level>        Effort level for the current session\n                          (low, medium, high, xhigh, max)\n  --environment <id>      Create a cloud session\n";

/**
 * `help` is what `--help` prints. A `reject-effort` file next to the script makes it refuse `--effort` as a CLI that never had the level would.
 */
const claude = (help = HELP) =>
  fakeCli(
    "claude",
    `if (argv[0] === "--version") console.log("2.1.334 (Claude Code)");
else if (argv[0] === "--help") process.stdout.write(${JSON.stringify(help)});
else if (argv.includes("--effort") && fs.existsSync(__filename + ".reject-effort")) { process.stderr.write("error: option '--effort <level>' argument 'xhigh' is invalid."); process.exit(1); }
else console.log(JSON.stringify({ type: "result", result: "claude answered", is_error: false }));`,
  );
const codex = () =>
  fakeCli(
    "codex",
    `if (argv[0] === "--version") { console.log("codex-cli 0.173.0"); process.exit(0); }
if (argv[0] === "debug") { process.stdout.write(${JSON.stringify(fixture("codex-models.json"))}); process.exit(0); }
fs.writeFileSync(argv[argv.indexOf("-o") + 1], "codex answered");`,
  );

async function setup(claudeHelp?: string) {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const claudeCli = claude(claudeHelp);
  const codexCli = codex();
  const providers = createProviders(db, vault, { claudeCommand: claudeCli.path, codexCommand: codexCli.path });
  const chat = createChat(db, bots, providers);
  const claudeProvider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const codexProvider = vault.add(LOCAL_OWNER, { name: "codex", kind: "codex_cli" });
  const bot = bots.create(LOCAL_OWNER, { name: "Writer", instructions: "Write.", selection: { providerId: claudeProvider.id, model: "claude-sonnet-5-5" }, tools: [] });
  const catalogReads: string[] = [];
  /** Each model list read takes the next promise here and waits for it, so a test can hold one read open while others run. A rejection fails that read. */
  const hold: { queue: Promise<void>[] } = { queue: [] };
  const listModels: typeof providers.listModels = async (owner, id, signal) => {
    catalogReads.push(id);
    await hold.queue.shift();
    return providers.listModels(owner, id, signal);
  };
  const settings = createSettingsApi({ vault, bots, providers: { ...providers, listModels } });
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    bots,
    chat,
    search: createSearch(db),
    settings,
    models: createModelsApi({ vault, providers, prefs: createModelPrefs(db) }),
    schedules: createSchedulesApi({ scheduler: createScheduler(db, createQueue(db), bots) }),
    approvals: createApprovalsApi({ db, bots }),
    memories: createMemoriesApi({ memories: createMemories(db), bots }),
    assets: { "/": { type: "text/html; charset=utf-8", body: "<title>test</title>" } },
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };
  const putEffort = (effort: string | null, seq: number) => call("PUT", `/api/bots/${bot.id}/effort`, { effort, seq });
  return { db, bots, chat, bot, claudeProvider, codexProvider, claudeCli, codexCli, catalogReads, hold, call, putEffort };
}

test("a bot starts with no effort and a count of 0, and a saved effort shows in the bot and bumps the count", async () => {
  const s = await setup();
  assert.deepEqual([s.bot.effort, s.bot.effortSeq], [null, 0]);

  const saved = await s.putEffort("high", 0);
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.json.effort, saved.json.effortSeq], ["high", 1]);
  const read = await s.call("GET", `/api/bots/${s.bot.id}`);
  assert.deepEqual([read.json.effort, read.json.effortSeq], ["high", 1]);

  const cleared = await s.putEffort(null, 1);
  assert.deepEqual([cleared.status, cleared.json.effort, cleared.json.effortSeq], [200, null, 2], "null goes back to the model's default");
});

test("a save made from a stale page is refused with 409 and the count to read again, and writes nothing", async () => {
  const s = await setup();
  await s.putEffort("high", 0);

  const stale = await s.putEffort("low", 0);
  assert.equal(stale.status, 409);
  assert.equal(stale.json.expect, 1);
  assert.match(stale.json.error, /changed since/);
  assert.equal(s.bots.get(LOCAL_OWNER, s.bot.id)!.effort, "high");

  const retried = await s.putEffort("low", stale.json.expect);
  assert.deepEqual([retried.status, retried.json.effort, retried.json.effortSeq], [200, "low", 2]);
});

test("two saves with the same count at once: one wins, the other gets 409, and the model list is read once", async () => {
  const s = await setup();
  const [a, b] = await Promise.all([s.putEffort("low", 0), s.putEffort("max", 0)]);

  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const winner = a.status === 200 ? a : b;
  const loser = a.status === 200 ? b : a;
  assert.equal(loser.json.expect, 1);
  assert.equal(s.bots.get(LOCAL_OWNER, s.bot.id)!.effort, winner.json.effort);
  assert.equal(s.catalogReads.length, 1, "the second save waited for the first and was refused before it asked the provider anything");
});

test("saves for different bots do not wait on each other: the second finishes while the first is still reading the model list", async () => {
  const s = await setup();
  const other = s.bots.create(LOCAL_OWNER, { name: "Editor", instructions: "Edit.", selection: { providerId: s.claudeProvider.id, model: "claude-sonnet-5-5" }, tools: [] });
  let release!: () => void;
  s.hold.queue.push(new Promise<void>((r) => (release = r)));
  const first = s.putEffort("low", 0);
  while (s.catalogReads.length === 0) await new Promise((r) => setImmediate(r));

  let deadline: NodeJS.Timeout | undefined;
  try {
    const second = await Promise.race([
      s.call("PUT", `/api/bots/${other.id}/effort`, { effort: "high", seq: 0 }),
      new Promise<never>((_, reject) => (deadline = setTimeout(() => reject(new Error("the second bot's save waited for the first")), 2000))),
    ]);
    assert.equal(second.status, 200);
  } finally {
    clearTimeout(deadline);
    release();
  }
  assert.equal((await first).status, 200);
});

test("switching the bot's model resets its effort and counts as a change, so a page that saw the old model gets 409", async () => {
  const s = await setup();
  await s.putEffort("high", 0);

  const same = await s.call("PATCH", `/api/bots/${s.bot.id}`, { name: "Writer 2" });
  assert.deepEqual([same.json.effort, same.json.effortSeq], ["high", 1], "an edit that keeps the model keeps the effort");

  const switched = await s.call("PATCH", `/api/bots/${s.bot.id}`, { model: "claude-opus-5-5" });
  assert.deepEqual([switched.status, switched.json.effort, switched.json.effortSeq], [200, null, 2]);

  const stale = await s.putEffort("low", 1);
  assert.deepEqual([stale.status, stale.json.expect], [409, 2]);
});

for (const [what, effort, lookup, status] of [
  ["a save that would work", "high", "ok", 200],
  ["an unsupported level", "ultra", "ok", 400],
  ["a failed lookup", "high", "fails", 502],
] as const) {
  test(`a model switch that lands while the model list loads wins over ${what}: the page gets 409 and the new model keeps no effort`, async () => {
    const s = await setup();
    let release!: () => void;
    let fail!: () => void;
    s.hold.queue.push(new Promise<void>((resolve, reject) => ((release = resolve), (fail = () => reject(new Error("the provider is down"))))));
    const saving = s.putEffort(effort, 0);
    while (s.catalogReads.length === 0) await new Promise((r) => setImmediate(r));

    await s.call("PATCH", `/api/bots/${s.bot.id}`, { model: "claude-opus-5-5" });
    (lookup === "fails" ? fail : release)();

    const lost = await saving;
    assert.deepEqual([lost.status, lost.json.expect], [409, 1], `without the switch this save answers ${status}`);
    const bot = s.bots.get(LOCAL_OWNER, s.bot.id)!;
    assert.deepEqual([bot.effort, bot.selection.model], [null, "claude-opus-5-5"]);
  });
}

test("the levels come from the installed CLI: one that lists fewer refuses the rest", async () => {
  const s = await setup("  --effort <level>        Effort level for the current session\n                          (low, medium, high)\n");
  const refused = await s.putEffort("xhigh", 0);
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /must be one of low, medium, high$/);
  assert.equal((await s.putEffort("high", 0)).status, 200);
});

test("a CLI whose help lists no levels offers no effort", async () => {
  const s = await setup("Usage: claude [options]\n");
  const refused = await s.putEffort("high", 0);
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /no effort levels/);
});

test("a CLI that refuses the saved level fails the reply with its own message, and the prompt is sent once", async () => {
  const s = await setup();
  await s.putEffort("xhigh", 0);
  writeFileSync(s.claudeCli.path + ".reject-effort", "");

  await assert.rejects(s.chat.send(LOCAL_OWNER, s.chat.start(LOCAL_OWNER, s.bot.id).id, "hi"), /argument 'xhigh' is invalid/);
  assert.equal(s.claudeCli.calls().filter((a) => a[0] === "-p").length, 1, "no second process is started to recover");
  assert.equal(s.bots.get(LOCAL_OWNER, s.bot.id)!.effort, "xhigh", "the saved choice is left for the person to change");
});

test("an effort the model does not list, a typed model with no list entry, and a bad body are refused", async () => {
  const s = await setup();
  const unknown = await s.putEffort("ultra", 0);
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /must be one of low, medium, high, xhigh, max/);

  await s.bots.update(LOCAL_OWNER, s.bot.id, { selection: { providerId: s.claudeProvider.id, model: "some-typed-id" } });
  const typed = await s.putEffort("high", 1);
  assert.equal(typed.status, 400);
  assert.match(typed.json.error, /no effort levels/);

  assert.equal((await s.call("PUT", `/api/bots/${s.bot.id}/effort`, { effort: 3, seq: 1 })).status, 400);
  assert.equal((await s.call("PUT", `/api/bots/${s.bot.id}/effort`, { effort: "high" })).status, 400);
  assert.equal((await s.call("PUT", `/api/bots/${s.bot.id}/effort`, { effort: "high", seq: -1 })).status, 400);
  assert.equal((await s.call("PUT", `/api/bots/00000000-0000-0000-0000-000000000000/effort`, { effort: null, seq: 0 })).status, 404);
  assert.equal(s.bots.get(LOCAL_OWNER, s.bot.id)!.effort, null, "none of those wrote anything");
});

test("the next reply uses the saved effort: Claude gets --effort, and a bot with none gets no flag", async () => {
  const s = await setup();
  const conv = s.chat.start(LOCAL_OWNER, s.bot.id);

  await s.chat.send(LOCAL_OWNER, conv.id, "first");
  await s.putEffort("xhigh", 0);
  await s.chat.send(LOCAL_OWNER, conv.id, "second");
  await s.putEffort(null, 1);
  await s.chat.send(LOCAL_OWNER, conv.id, "third");

  const runs = s.claudeCli.calls().filter((a) => a[0] === "-p");
  assert.deepEqual(runs.map((a) => a.slice(a.indexOf("--model"))), [["--model", "claude-sonnet-5-5"], ["--model", "claude-sonnet-5-5", "--effort", "xhigh"], ["--model", "claude-sonnet-5-5"]]);
});

test("Codex gets the effort as a config override", async () => {
  const s = await setup();
  s.bots.update(LOCAL_OWNER, s.bot.id, { selection: { providerId: s.codexProvider.id, model: "gpt-6.2-sol" } });
  await s.putEffort("ultra", 1);
  await s.chat.send(LOCAL_OWNER, s.chat.start(LOCAL_OWNER, s.bot.id).id, "hi");
  const run = s.codexCli.calls().find((a) => a[0] === "exec")!;
  assert.deepEqual(run.slice(0, 5), ["exec", "-m", "gpt-6.2-sol", "-c", 'model_reasoning_effort="ultra"']);
});

test("a backup or fallback model answers with its own default, never the effort chosen for the bot's model", async () => {
  const limited = createServer((_req, res) => res.writeHead(429, { "Retry-After": "3600" }).end("{}"));
  servers.push(limited);
  await new Promise<void>((r) => limited.listen(0, "127.0.0.1", r));
  const db = openDb(join(tmp, "fallback.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const cli = claude();
  const providers = createProviders(db, vault, { claudeCommand: cli.path, openRouter: { baseUrl: `http://127.0.0.1:${(limited.address() as AddressInfo).port}` } });
  const or = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-or-v1-test-key-0123456789" });
  const backup = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  providers.setFallback(LOCAL_OWNER, { providerId: backup.id, model: "sonnet" });

  const out = await providers.run(LOCAL_OWNER, { providerId: or.id, model: "a/b", effort: "high" }, { prompt: "hi" }, { botId: "b" });
  assert.equal(out.text, "claude answered");
  const run = cli.calls().find((a) => a[0] === "-p")!;
  assert.deepEqual(run.slice(run.indexOf("--model")), ["--model", "sonnet"]);

  providers.setFallback(LOCAL_OWNER, null);
  await providers.run(LOCAL_OWNER, { providerId: or.id, model: "a/b", effort: "high" }, { prompt: "hi" }, { botId: "b", backup: { providerId: backup.id, model: "opus" } });
  const viaBackup = cli.calls().filter((a) => a[0] === "-p").at(-1)!;
  assert.deepEqual(viaBackup.slice(viaBackup.indexOf("--model")), ["--model", "opus"], "a bot's own backup model gets no effort either");
});
