import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setRule } from "../src/approvals/approvals.ts";
import { createBots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSearch } from "../src/search/search.ts";
import { createTransfer, EXPORT_VERSION, exportToMarkdown, ImportRejected, type ExportFile } from "../src/transfer/transfer.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const KEY_MARKER = "sk-or-v1-SECRET-KEY-MARKER-0123456789abcdef";

let tmp: string;
const dbs: { close(): void }[] = [];
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-transfer-"));
});
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  for (const d of dbs.splice(0)) d.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** A whole install in its own folder: database, vault key, workspaces. */
function install(name: string) {
  const dir = join(tmp, name);
  const db = openDb(":memory:");
  dbs.push(db);
  const key = loadMasterKey(join(tmp, `${name}.key`));
  const vault = createVault(db, key);
  const bots = createBots(db, vault, { workspacesRoot: join(dir, "workspaces") });
  const providers = createProviders(db, vault);
  const chat = createChat(db, bots, { run: async () => ({ text: "unused" }) });
  const transfer = createTransfer({ db, vault, bots, providers });
  return { db, key, vault, bots, providers, chat, transfer };
}
type Install = ReturnType<typeof install>;

/** Provider names, bots with rules, a fallback and two conversations, one of them with markdown-hostile text. */
function populate(a: Install, opts: { withOpenRouter?: boolean } = {}): void {
  const claude = a.vault.add(LOCAL_OWNER, { name: "My Claude", kind: "claude_cli" });
  const codex = a.vault.add(LOCAL_OWNER, { name: "My Codex", kind: "codex_cli" });
  const router = opts.withOpenRouter ? a.vault.add(LOCAL_OWNER, { name: "Router", kind: "openrouter", apiKey: KEY_MARKER }) : undefined;
  const helper = a.bots.create(LOCAL_OWNER, {
    name: "Helper",
    description: "Answers short questions.\nAsks before it browses.",
    instructions: "Be brief.\n```\nnot a fence\n```",
    selection: { providerId: claude.id, model: "opus" },
    backup: { providerId: codex.id, model: "gpt-backup" },
    tools: ["web_search", "workspace_files"],
  });
  a.bots.create(LOCAL_OWNER, { name: "Coder", instructions: "", selection: { providerId: codex.id, model: "gpt" }, tools: [] });
  if (router) a.bots.create(LOCAL_OWNER, { name: "Cloud", instructions: "Use the cloud.", selection: { providerId: router.id, model: "m/x" }, tools: ["http_request"] });
  setRule(a.db, { ownerId: LOCAL_OWNER, botId: helper.id, tool: "web_search", rule: "block" });
  setRule(a.db, { ownerId: LOCAL_OWNER, botId: helper.id, tool: "acp", rule: "block" }); // its ACP tool may not ask
  a.providers.setFallback(LOCAL_OWNER, { providerId: codex.id, model: "gpt-fallback" });

  const c1 = a.chat.start(LOCAL_OWNER, helper.id);
  const insert = a.db.prepare("INSERT INTO messages (owner_id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)");
  insert.run(LOCAL_OWNER, c1.id, "user", "Hello there", "2026-01-01T10:00:00.000Z");
  insert.run(LOCAL_OWNER, c1.id, "assistant", "Hi!\n```js\nconsole.log(1)\n```\n# not a heading of ours", "2026-01-01T10:00:01.000Z");
  a.chat.start(LOCAL_OWNER, helper.id); // an empty conversation survives too
}

/** What two installs must agree on once one has imported the other's export. */
const withoutTime = ({ exportedAt: _, ...rest }: ExportFile) => rest;

test("the round trip: a fresh install imported from an export exports the same data", () => {
  const a = install("a");
  populate(a);
  const exported = a.transfer.export(LOCAL_OWNER);
  assert.equal(exported.version, 1, "no bot has a tool scope, so older builds can still read it");
  assert.equal(exported.bots.length, 2);
  assert.equal(exported.conversations.length, 2);
  assert.deepEqual(exported.bots.find((b) => b.name === "Helper")!.toolRules, { web_search: "block", acp: "block" });

  const b = install("b");
  const report = b.transfer.import(LOCAL_OWNER, JSON.parse(JSON.stringify(exported)));
  assert.deepEqual(report.created, { providers: 2, bots: 2, conversations: 2, fallback: true });
  assert.deepEqual(report.alreadyHad, { providers: 0, bots: 0, conversations: 0 });
  assert.deepEqual(report.skipped, []);

  assert.deepEqual(withoutTime(b.transfer.export(LOCAL_OWNER)), withoutTime(exported));
  const helper = b.bots.list(LOCAL_OWNER).find((x) => x.name === "Helper")!;
  assert.equal(b.chat.messages(LOCAL_OWNER, b.chat.list(LOCAL_OWNER, helper.id).find((c) => c.preview === "Hello there")!.id).length, 2);
});

test("importing the same file again changes nothing", () => {
  const a = install("a");
  populate(a);
  const file = JSON.parse(JSON.stringify(a.transfer.export(LOCAL_OWNER)));
  const b = install("b");
  b.transfer.import(LOCAL_OWNER, file);
  const once = withoutTime(b.transfer.export(LOCAL_OWNER));

  const again = b.transfer.import(LOCAL_OWNER, file);
  assert.deepEqual(again.created, { providers: 0, bots: 0, conversations: 0, fallback: false });
  assert.deepEqual(again.alreadyHad, { providers: 2, bots: 2, conversations: 2 });
  assert.deepEqual(withoutTime(b.transfer.export(LOCAL_OWNER)), once);
});

test("an import adds what is missing and leaves existing bots, conversations and the fallback alone", () => {
  const a = install("a");
  populate(a);
  const file = a.transfer.export(LOCAL_OWNER);

  const b = install("b");
  const claude = b.vault.add(LOCAL_OWNER, { name: "My Claude", kind: "claude_cli" });
  const mine = b.bots.create(LOCAL_OWNER, { name: "Helper", instructions: "my own", selection: { providerId: claude.id, model: "sonnet" }, tools: [] });
  b.providers.setFallback(LOCAL_OWNER, { providerId: claude.id, model: "keep-me" });

  const report = b.transfer.import(LOCAL_OWNER, file);
  assert.equal(report.created.bots, 1);
  assert.equal(report.created.fallback, false);
  assert.equal(b.bots.get(LOCAL_OWNER, mine.id)!.instructions, "my own");
  assert.equal(b.providers.getFallback(LOCAL_OWNER)!.model, "keep-me");
  assert.equal(b.chat.list(LOCAL_OWNER, mine.id).length, 2); // the conversations still attach to the bot with that name
});

test("an OpenRouter bot waits for its key: skipped with a reason, and a second import finishes the job", () => {
  const a = install("a");
  populate(a, { withOpenRouter: true });
  const file = a.transfer.export(LOCAL_OWNER);
  a.chat.start(LOCAL_OWNER, a.bots.list(LOCAL_OWNER).find((x) => x.name === "Cloud")!.id);

  const b = install("b");
  const first = b.transfer.import(LOCAL_OWNER, JSON.parse(JSON.stringify(a.transfer.export(LOCAL_OWNER))));
  assert.equal(first.created.bots, 2);
  assert.ok(first.skipped.some((s) => s.includes('"Router"') && s.includes("API key")));
  assert.ok(first.skipped.some((s) => s.includes('Bot "Cloud"')));
  assert.equal(b.bots.list(LOCAL_OWNER).some((x) => x.name === "Cloud"), false);

  b.vault.add(LOCAL_OWNER, { name: "Router", kind: "openrouter", apiKey: "a-different-key-on-this-machine" });
  const second = b.transfer.import(LOCAL_OWNER, JSON.parse(JSON.stringify(a.transfer.export(LOCAL_OWNER))));
  assert.equal(second.created.bots, 1);
  assert.equal(second.created.conversations, 1);
  assert.deepEqual(second.skipped, []);
  assert.equal(file.bots.length, 3);
  assert.deepEqual(withoutTime(b.transfer.export(LOCAL_OWNER)), withoutTime(a.transfer.export(LOCAL_OWNER)));
});

test("secrets are never exported: not the API key, not the ciphertext, not the master key", () => {
  const a = install("a");
  populate(a, { withOpenRouter: true });
  const exported = a.transfer.export(LOCAL_OWNER);
  const json = JSON.stringify(exported);
  const markdown = exportToMarkdown(exported);
  const stored = (a.db.prepare("SELECT secret FROM providers WHERE kind = 'openrouter'").get() as { secret: Uint8Array }).secret;
  assert.ok(stored.length > 0, "the test has a stored secret to look for");

  const forbidden = [KEY_MARKER, "SECRET-KEY-MARKER", Buffer.from(stored).toString("base64"), Buffer.from(stored).toString("hex"), a.key.toString("base64"), a.key.toString("hex"), JSON.stringify(Array.from(stored))];
  for (const text of [json, markdown]) {
    for (const needle of forbidden) assert.equal(text.includes(needle), false, `export leaked ${needle.slice(0, 12)}…`);
  }
  assert.deepEqual(exported.providers.find((p) => p.name === "Router"), { name: "Router", kind: "openrouter" });
  assert.deepEqual(Object.keys(exported.providers[0]!).sort(), ["kind", "name"]);
});

test("a file that carries a key does not make the importer store it", () => {
  const b = install("b");
  const hostile = {
    format: "deorbital-export",
    version: 1,
    providers: [{ name: "Router", kind: "openrouter", apiKey: KEY_MARKER, secret: KEY_MARKER }],
    bots: [{ name: "Cloud", instructions: "", provider: "Router", model: "m", tools: [] }],
  };
  const report = b.transfer.import(LOCAL_OWNER, hostile);
  assert.equal(b.vault.list(LOCAL_OWNER).length, 0);
  assert.equal(report.created.providers, 0);
  assert.equal(report.created.bots, 0);
});

test("a file that is not a usable export is refused before anything is written", () => {
  const b = install("b");
  const bad: [string, unknown][] = [
    ["not an object", "hello"],
    ["wrong format", { format: "other", version: 1 }],
    ["no version", { format: "deorbital-export" }],
    ["a newer version", { format: "deorbital-export", version: EXPORT_VERSION + 1 }],
    ["bots that are not a list", { format: "deorbital-export", version: 1, bots: {} }],
    ["a bad message role", { format: "deorbital-export", version: 1, conversations: [{ id: "a".repeat(36), bot: "x", createdAt: "2026-01-01T00:00:00Z", messages: [{ role: "system", content: "x", createdAt: "2026-01-01T00:00:00Z" }] }] }],
    ["a conversation id that is not an id", { format: "deorbital-export", version: 1, conversations: [{ id: "nope", bot: "x", createdAt: "2026-01-01T00:00:00Z", messages: [] }] }],
  ];
  for (const [what, value] of bad) assert.throws(() => b.transfer.import(LOCAL_OWNER, value), ImportRejected, what);

  // A good provider and bot in front of a bad conversation must not be half-imported.
  assert.throws(
    () =>
      b.transfer.import(LOCAL_OWNER, {
        format: "deorbital-export",
        version: 1,
        providers: [{ name: "P", kind: "claude_cli" }],
        bots: [{ name: "B", instructions: "", provider: "P", model: "m", tools: [] }],
        conversations: [{ id: "bad" }],
      }),
    ImportRejected,
  );
  assert.equal(b.vault.list(LOCAL_OWNER).length, 0);
  assert.equal(b.bots.list(LOCAL_OWNER).length, 0);
});

test("a provider with a blank name refuses the file before any provider is written", () => {
  const b = install("b");
  const file = (name: string) => ({ format: "deorbital-export", version: 1, providers: [{ name: "P", kind: "claude_cli" }, { name, kind: "claude_cli" }] });
  for (const name of ["", "   "]) assert.throws(() => b.transfer.import(LOCAL_OWNER, file(name)), ImportRejected, JSON.stringify(name));
  assert.equal(b.vault.list(LOCAL_OWNER).length, 0);
});

test("provider names that differ only in surrounding spaces are one provider, as the vault stores them", () => {
  const b = install("b");
  const report = b.transfer.import(LOCAL_OWNER, {
    format: "deorbital-export",
    version: 1,
    providers: [{ name: "P ", kind: "claude_cli" }, { name: "P", kind: "claude_cli" }],
    bots: [{ name: "B", instructions: "", provider: " P", model: "m", backup: { provider: "P ", model: "n" }, tools: [] }],
    settings: { fallback: { provider: " P ", model: "f" } },
  });
  assert.deepEqual(report.skipped, []);
  assert.equal(report.created.providers, 1);
  assert.equal(report.alreadyHad.providers, 1);
  assert.equal(report.created.bots, 1);
  assert.deepEqual(b.vault.list(LOCAL_OWNER).map((p) => p.name), ["P"]);
  assert.equal(b.bots.list(LOCAL_OWNER)[0]!.backup?.model, "n");
  assert.equal(b.providers.getFallback(LOCAL_OWNER)?.model, "f");
});

test("an old export without newer sections imports, and sections this version does not read are reported", () => {
  const b = install("b");
  const report = b.transfer.import(LOCAL_OWNER, {
    format: "deorbital-export",
    version: 1,
    providers: [{ name: "P", kind: "claude_cli", futureField: 1 }],
    bots: [{ name: "B", instructions: "hi", provider: "P", model: "m", tools: ["web_search", "web_search"], memories: ["a memory"], toolRules: { web_search: "allow", unknown_tool: "block", workspace_files: "nonsense" } }],
    aboutMe: "from a newer version",
  });
  assert.deepEqual(report.ignored, ["aboutMe"]);
  assert.equal(report.created.bots, 1);
  assert.deepEqual(b.transfer.export(LOCAL_OWNER).bots[0]!.toolRules, { web_search: "allow" });
});

test("a bot exported with the computer tool on imports without it, with its other tools and rules", () => {
  const b = install("b");
  const report = b.transfer.import(LOCAL_OWNER, {
    format: "deorbital-export",
    version: 1,
    providers: [{ name: "P", kind: "claude_cli" }],
    bots: [{ name: "Driver", instructions: "", provider: "P", model: "m", tools: ["memory", "computer"], toolRules: { computer: "allow", memory: "block" } }],
  });
  assert.deepEqual(report.skipped, []);
  assert.equal(report.created.bots, 1);
  const [bot] = b.transfer.export(LOCAL_OWNER).bots;
  assert.deepEqual([bot!.tools, bot!.toolRules], [["memory"], { memory: "block" }]);
});

test("a message from a conversation whose bot is missing is reported, not guessed at", () => {
  const b = install("b");
  const report = b.transfer.import(LOCAL_OWNER, {
    format: "deorbital-export",
    version: 1,
    conversations: [{ id: "b".repeat(36), bot: "Ghost", createdAt: "2026-01-01T00:00:00Z", messages: [] }],
  });
  assert.equal(report.created.conversations, 0);
  assert.ok(report.skipped.some((s) => s.includes("Ghost")));
});

test("another owner's records are not exported, and cannot be overwritten by an import", () => {
  const a = install("a");
  populate(a);
  a.db.prepare("INSERT INTO users (id, name) VALUES ('bob', 'Bob')").run();
  const bob = "bob" as typeof LOCAL_OWNER;
  const bobProvider = a.vault.add(bob, { name: "Bobs", kind: "claude_cli" });
  a.bots.create(bob, { name: "Secret bot", instructions: "bob only", selection: { providerId: bobProvider.id, model: "m" }, tools: [] });
  const mine = JSON.stringify(a.transfer.export(LOCAL_OWNER));
  assert.equal(mine.includes("Secret bot"), false);
  assert.equal(mine.includes("Bobs"), false);

  const file = a.transfer.export(LOCAL_OWNER);
  const report = a.transfer.import(bob, file);
  assert.equal(report.created.bots, 2); // Bob has none of them, so he gets his own copies
  assert.equal(report.alreadyHad.conversations, 2); // conversation ids are unique across the database: Bob cannot take Alice's
  assert.equal(a.chat.list(LOCAL_OWNER, a.bots.list(LOCAL_OWNER).find((x) => x.name === "Helper")!.id).length, 2);
});

test("the Markdown export is readable and keeps text that looks like Markdown inside a fence", () => {
  const a = install("a");
  populate(a);
  const md = exportToMarkdown(a.transfer.export(LOCAL_OWNER));
  assert.match(md, /^# Deorbital export/);
  assert.match(md, /### Helper/);
  assert.match(md, /- Model: opus on My Claude/);
  assert.match(md, /- Backup model: gpt-backup on My Codex/);
  assert.match(md, /- Tool rules: web_search = block, acp = block/);
  assert.match(md, /- Fallback when a provider is exhausted: gpt-fallback on My Codex/);
  assert.match(md, /\*\*You\*\* \(2026-01-01T10:00:00.000Z\)\n\n```\nHello there\n```/);
  assert.match(md, /````\nHi!\n```js\nconsole.log\(1\)\n```\n# not a heading of ours\n````/);
});

// ---- over HTTP

async function serve(a: Install): Promise<string> {
  const unused = (): never => {
    throw new Error("not used");
  };
  const scheduler = createScheduler(a.db, createQueue(a.db), a.bots);
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(a.db),
    bots: a.bots,
    chat: a.chat,
    settings: createSettingsApi({ vault: a.vault, bots: a.bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } }),
    schedules: createSchedulesApi({ scheduler }),
    approvals: createApprovalsApi({ db: a.db, bots: a.bots }),
    search: createSearch(a.db),
    memories: createMemoriesApi({ memories: createMemories(a.db), bots: a.bots }),
    transfer: a.transfer,
    assets: loadAssets(),
    allowedHosts: ["127.0.0.1"],
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("over HTTP: download the JSON and the Markdown, import into a fresh install, and the API key never travels", async () => {
  const a = install("a");
  populate(a, { withOpenRouter: true });
  const base = await serve(a);

  const jsonRes = await fetch(`${base}/api/export?format=json`);
  assert.equal(jsonRes.status, 200);
  assert.match(jsonRes.headers.get("content-disposition")!, /^attachment; filename="deorbital-export-\d{4}-\d{2}-\d{2}\.json"$/);
  const jsonBody = await jsonRes.text();
  const mdRes = await fetch(`${base}/api/export?format=markdown`);
  assert.match(mdRes.headers.get("content-type")!, /^text\/markdown/);
  assert.match(mdRes.headers.get("content-disposition")!, /\.md"$/);
  const mdBody = await mdRes.text();
  for (const body of [jsonBody, mdBody]) assert.equal(body.includes("SECRET-KEY-MARKER"), false);

  const b = install("b");
  const baseB = await serve(b);
  const post = (body: string, headers: Record<string, string> = { "Content-Type": "application/json" }) => fetch(`${baseB}/api/import`, { method: "POST", headers, body });
  const imported = await post(jsonBody);
  assert.equal(imported.status, 200);
  const report = (await imported.json()) as { created: { bots: number; conversations: number }; skipped: string[] };
  assert.equal(report.created.bots, 2);
  assert.equal(report.created.conversations, 2);
  assert.equal(report.skipped.length, 2); // Router and the Cloud bot wait for a key on this machine

  assert.equal((await post("{not json")).status, 400);
  const rejected = await post(JSON.stringify({ format: "other", version: 1 }));
  assert.equal(rejected.status, 400);
  assert.match(((await rejected.json()) as { error: string }).error, /not a Deorbital export/);
  assert.equal((await post("{}", { "Content-Type": "text/plain" })).status, 415);
});

test("over HTTP: an import larger than an ordinary request is accepted", async () => {
  const b = install("b");
  const base = await serve(b);
  const big = "x".repeat(2 * 1024 * 1024);
  const res = await fetch(`${base}/api/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format: "deorbital-export", version: 1, providers: [{ name: "P", kind: "claude_cli" }], bots: [{ name: "B", instructions: big, provider: "P", model: "m", tools: [] }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(b.bots.list(LOCAL_OWNER)[0]!.instructions.length, big.length);
});

test("over HTTP: an import with half of a UTF-16 pair in a provider name is refused and changes nothing", async () => {
  const b = install("b");
  const base = await serve(b);
  const res = await fetch(`${base}/api/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format: "deorbital-export", version: 1, providers: [{ name: "P", kind: "claude_cli" }, { name: "Q\ud800", kind: "codex_cli" }] }),
  });
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /broken character/);
  assert.deepEqual(b.vault.list(LOCAL_OWNER), []);
});

test("over HTTP: a request from another site is refused", async () => {
  const a = install("a");
  const base = await serve(a);
  const res = await fetch(`${base}/api/import`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://evil.example" }, body: "{}" });
  assert.equal(res.status, 403);
});

test("a bot's description is exported, comes back on import and in the readable export, and an older file without one imports as empty", () => {
  const a = install("a");
  populate(a);
  const exported = a.transfer.export(LOCAL_OWNER);
  assert.equal(exported.bots.find((b) => b.name === "Helper")!.description, "Answers short questions.\nAsks before it browses.");
  assert.equal(exported.bots.find((b) => b.name === "Coder")!.description, "");
  assert.match(exportToMarkdown(exported), /Description:\n\n```\nAnswers short questions\.\nAsks before it browses\.\n```/);

  const b = install("b");
  b.transfer.import(LOCAL_OWNER, JSON.parse(JSON.stringify(exported)));
  assert.equal(b.bots.list(LOCAL_OWNER).find((x) => x.name === "Helper")!.description, "Answers short questions.\nAsks before it browses.");

  const older = JSON.parse(JSON.stringify(exported)) as { bots: Record<string, unknown>[] };
  for (const bot of older.bots) delete bot.description;
  const c = install("c");
  assert.deepEqual(c.transfer.import(LOCAL_OWNER, older).skipped, []);
  assert.equal(c.bots.list(LOCAL_OWNER).find((x) => x.name === "Helper")!.description, "");
});

test("a description that is not text rejects the file, and one over 2,000 characters skips that bot with the reason", () => {
  const file = (description: unknown) => ({ format: "deorbital-export", version: 1, providers: [{ name: "P", kind: "claude_cli" }], bots: [{ name: "B", description, instructions: "", provider: "P", model: "m", tools: [] }] });
  const b = install("b");
  assert.throws(() => b.transfer.import(LOCAL_OWNER, file(5)), ImportRejected);
  assert.deepEqual(b.bots.list(LOCAL_OWNER), []);

  const report = b.transfer.import(LOCAL_OWNER, file("x".repeat(2001)));
  assert.equal(report.created.bots, 0);
  assert.match(report.skipped.join("\n"), /Bot "B" was not imported: .*description is at most 2000 characters/);
});

test("a bot's backup model is exported by provider name and model, and import restores it where that provider exists", () => {
  const a = install("a");
  populate(a);
  const exported = a.transfer.export(LOCAL_OWNER);
  assert.deepEqual(exported.bots.find((b) => b.name === "Helper")!.backup, { provider: "My Codex", model: "gpt-backup" });
  assert.equal(exported.bots.find((b) => b.name === "Coder")!.backup, null);

  const b = install("b");
  const codex = b.vault.add(LOCAL_OWNER, { name: "My Codex", kind: "codex_cli" });
  const report = b.transfer.import(LOCAL_OWNER, JSON.parse(JSON.stringify(exported)));
  assert.deepEqual(report.skipped, []);
  const helper = b.bots.list(LOCAL_OWNER).find((x) => x.name === "Helper")!;
  assert.deepEqual(helper.backup, { providerId: codex.id, model: "gpt-backup" });
  assert.equal(b.bots.list(LOCAL_OWNER).find((x) => x.name === "Coder")!.backup, null);
});

test("a bot whose backup provider is missing here is created without a backup, and the import says so", () => {
  const file = {
    format: "deorbital-export",
    version: 1,
    providers: [
      { name: "P", kind: "claude_cli" },
      { name: "Router", kind: "openrouter" },
    ],
    bots: [
      { name: "Needs router", instructions: "", provider: "P", model: "m", backup: { provider: "Router", model: "m/x" }, tools: [] },
      { name: "Unlisted", instructions: "", provider: "P", model: "m", backup: { provider: "Nowhere", model: "m" }, tools: [] },
      { name: "Blank model", instructions: "", provider: "P", model: "m", backup: { provider: "P", model: "  " }, tools: [] },
    ],
  };
  const b = install("b");
  const report = b.transfer.import(LOCAL_OWNER, file);
  assert.equal(report.created.bots, 3);
  for (const bot of b.bots.list(LOCAL_OWNER)) assert.equal(bot.backup, null, bot.name);
  for (const name of ["Needs router", "Unlisted", "Blank model"]) {
    assert.ok(report.skipped.some((s) => s === `The backup model on "${name}" was not imported because that provider is not set up here.`), name);
  }
});

test("an older file with no backup field imports a bot with no backup and no note", () => {
  const a = install("a");
  populate(a);
  const older = JSON.parse(JSON.stringify(a.transfer.export(LOCAL_OWNER))) as { bots: Record<string, unknown>[] };
  for (const bot of older.bots) delete bot.backup;
  const b = install("b");
  const report = b.transfer.import(LOCAL_OWNER, older);
  assert.deepEqual(report.skipped, []);
  assert.equal(report.created.bots, 2);
  for (const bot of b.bots.list(LOCAL_OWNER)) assert.equal(bot.backup, null);
});

test("re-importing a file leaves an existing bot's backup as it is", () => {
  const a = install("a");
  populate(a);
  const file = JSON.parse(JSON.stringify(a.transfer.export(LOCAL_OWNER)));
  const b = install("b");
  const claude = b.vault.add(LOCAL_OWNER, { name: "My Claude", kind: "claude_cli" });
  const mine = b.bots.create(LOCAL_OWNER, { name: "Helper", instructions: "", selection: { providerId: claude.id, model: "sonnet" }, backup: { providerId: claude.id, model: "haiku" }, tools: [] });
  b.transfer.import(LOCAL_OWNER, file);
  b.transfer.import(LOCAL_OWNER, file);
  assert.deepEqual(b.bots.get(LOCAL_OWNER, mine.id)!.backup, { providerId: claude.id, model: "haiku" });
});

test("a backup that is not a provider and a model rejects the file", () => {
  const file = (backup: unknown) => ({ format: "deorbital-export", version: 1, providers: [{ name: "P", kind: "claude_cli" }], bots: [{ name: "B", instructions: "", provider: "P", model: "m", backup, tools: [] }] });
  const b = install("b");
  for (const bad of ["opus", { provider: "P" }, { model: "m" }, { provider: 1, model: "m" }]) assert.throws(() => b.transfer.import(LOCAL_OWNER, file(bad)), ImportRejected);
  assert.deepEqual(b.bots.list(LOCAL_OWNER), []);
});

test("over HTTP: a backup travels through export and import and reads back on GET /api/bots/:id", async () => {
  const a = install("a");
  populate(a);
  const base = await serve(a);
  const body = await (await fetch(`${base}/api/export?format=json`)).text();

  const b = install("b");
  const codex = b.vault.add(LOCAL_OWNER, { name: "My Codex", kind: "codex_cli" });
  const baseB = await serve(b);
  assert.equal((await fetch(`${baseB}/api/import`, { method: "POST", headers: { "Content-Type": "application/json" }, body })).status, 200);
  const helper = b.bots.list(LOCAL_OWNER).find((x) => x.name === "Helper")!;
  const got = (await (await fetch(`${baseB}/api/bots/${helper.id}`)).json()) as { backupProviderId: string | null; backupModel: string | null };
  assert.deepEqual([got.backupProviderId, got.backupModel], [codex.id, "gpt-backup"]);
});
