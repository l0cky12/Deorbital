import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { parseModels as parseCodexModels } from "../src/providers/codex.ts";
import { createProviders } from "../src/providers/providers.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const API_KEY = "sk-or-v1-PLAINTEXT-MARKER-0123456789abcdef";
const BOB = "bob" as OwnerId;
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");
// Any flag that decides what the CLI may do. The drivers must leave all of these to the CLI itself.
const SAFETY_FLAGS = /permission|sandbox|approval|bypass|dangerous|yolo|full-auto|allowed|tools|skip-git|trust/i;

let tmp: string;
let server: Server;
let seen: { method: string; url: string; auth?: string; body: string }[];
let respond: (req: IncomingMessage, body: string) => { status: number; json: unknown };

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-providers-"));
  seen = [];
  respond = (req, body) =>
    req.url === "/models"
      ? { status: 200, json: JSON.parse(fixture("openrouter-models.json")) }
      : { status: 200, json: { choices: [{ message: { role: "assistant", content: `reply from ${JSON.parse(body).model}` } }] } };
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      const { status, json } = respond(req, body);
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(json));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
afterEach(async () => {
  await new Promise((r) => server.close(r));
  rmSync(tmp, { recursive: true, force: true });
});

/** A stand-in CLI: a node script that logs argv, stdin and cwd to `<script>.log`, then runs `body`. */
function fakeCli(name: string, body: string): { path: string; calls: () => { argv: string[]; stdin: string; cwd: string }[] } {
  const path = join(tmp, name);
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
fs.appendFileSync(__filename + ".log", JSON.stringify({ argv, stdin, cwd: process.cwd() }) + "\\n");
${body}
`,
  );
  chmodSync(path, 0o755);
  const log = `${path}.log`;
  return { path, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}

const fakeClaude = () =>
  fakeCli("claude", `console.log(JSON.stringify({ type: "result", is_error: false, result: "claude says: " + argv[argv.indexOf("--model") + 1] }));`);
const fakeCodex = () =>
  fakeCli(
    "codex",
    `if (argv[0] === "debug") { process.stdout.write(${JSON.stringify(fixture("codex-models.json"))}); process.exit(0); }
fs.writeFileSync(argv[argv.indexOf("-o") + 1], "codex says: " + argv[argv.indexOf("-m") + 1]);`,
  );

let dbCount = 0;
function setup(cli: { claude?: string; codex?: string } = {}) {
  const db = openDb(join(tmp, `app-${dbCount++}.db`));
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const port = (server.address() as AddressInfo).port;
  const providers = createProviders(vault, {
    openRouter: { baseUrl: `http://127.0.0.1:${port}` },
    claudeCommand: cli.claude,
    codexCommand: cli.codex,
  });
  const openrouter = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: API_KEY });
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const codex = vault.add(LOCAL_OWNER, { name: "codex", kind: "codex_cli" });
  return { vault, providers, openrouter, claude, codex };
}

test("OpenRouter: the real model list is normalized, and the key is sent only as a bearer header", async () => {
  const { providers, openrouter } = setup();
  const models = await providers.listModels(LOCAL_OWNER, openrouter.id);

  assert.equal(models.length, 3);
  assert.deepEqual(models.find((m) => m.id === "~google/gemini-hydrogen-latest"), {
    id: "~google/gemini-hydrogen-latest",
    name: "Google: Gemini Hydrogen Latest",
    contextLength: 1048576,
  });
  assert.ok(models.every((m) => typeof m.id === "string" && typeof m.name === "string" && typeof m.contextLength === "number"));
  assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [["GET", "/models", `Bearer ${API_KEY}`]]);
});

test("OpenRouter: malformed list entries are dropped and a missing context length becomes null", async () => {
  respond = () => ({ status: 200, json: { data: [{ id: "a/b", name: "AB" }, { name: "no id" }, null, { id: "c/d", context_length: 8 }] } });
  const { providers, openrouter } = setup();
  assert.deepEqual(await providers.listModels(LOCAL_OWNER, openrouter.id), [
    { id: "a/b", name: "AB", contextLength: null },
    { id: "c/d", name: "c/d", contextLength: 8 },
  ]);

  respond = () => ({ status: 200, json: { nope: true } });
  await assert.rejects(providers.listModels(LOCAL_OWNER, openrouter.id), /no data list/);
});

test("OpenRouter: each call carries its own model, so switching models needs no other change", async () => {
  const { providers, openrouter } = setup();
  const a = await providers.run(LOCAL_OWNER, { providerId: openrouter.id, model: "stepfun/step-5" }, { prompt: "hi" });
  const b = await providers.run(LOCAL_OWNER, { providerId: openrouter.id, model: "openai/other" }, { prompt: "hi" });

  assert.equal(a.text, "reply from stepfun/step-5");
  assert.equal(b.text, "reply from openai/other");
  const bodies = seen.map((s) => JSON.parse(s.body));
  assert.deepEqual(bodies[0], { model: "stepfun/step-5", messages: [{ role: "user", content: "hi" }] });
  assert.equal(bodies[1].model, "openai/other");
  for (const s of seen) assert.ok(!s.body.includes(API_KEY), "the key must never be in a request body");
});

test("OpenRouter: failures name the status and the server's message but never the key", async () => {
  const { providers, openrouter } = setup();
  const sel = { providerId: openrouter.id, model: "m" };

  respond = () => ({ status: 401, json: { error: { code: 401, message: "No auth credentials found" } } });
  const err = await providers.run(LOCAL_OWNER, sel, { prompt: "hi" }).catch((e: Error) => e);
  assert.match((err as Error).message, /401.*No auth credentials found/);
  assert.ok(!(err as Error).message.includes(API_KEY));

  respond = () => ({ status: 200, json: { error: { message: "provider down" } } });
  await assert.rejects(providers.run(LOCAL_OWNER, sel, { prompt: "hi" }), /provider down/);

  respond = () => ({ status: 200, json: { choices: [{ message: { content: null } }] } });
  await assert.rejects(providers.run(LOCAL_OWNER, sel, { prompt: "hi" }), /no text/);
});

test("Claude CLI: aliases are listed without starting the CLI, and run passes the model, prompt and workspace", async () => {
  const claude = fakeClaude();
  const p = setup({ claude: claude.path });
  const workspace = join(tmp, "workspace");
  mkdirSync(workspace);

  const models = await p.providers.listModels(LOCAL_OWNER, p.claude.id);
  assert.deepEqual(models.map((m) => m.id), ["opus", "sonnet", "haiku"]);
  assert.equal(claude.calls().length, 0);

  const out = await p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" }, { prompt: "write a haiku", cwd: workspace });
  assert.equal(out.text, "claude says: sonnet");
  const [call] = claude.calls();
  assert.deepEqual(call!.argv, ["-p", "--output-format", "json", "--model", "sonnet"]);
  assert.equal(call!.stdin, "write a haiku");
  assert.equal(call!.cwd, realpathSync(workspace));
});

test("Claude CLI: switching the model changes only --model, and no safety flag is ever passed", async () => {
  const claude = fakeClaude();
  const p = setup({ claude: claude.path });
  for (const model of ["sonnet", "opus", "claude-haiku-5-5"]) {
    const out = await p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model }, { prompt: "hi" });
    assert.equal(out.text, `claude says: ${model}`);
  }
  const calls = claude.calls();
  assert.deepEqual(calls.map((c) => c.argv[c.argv.indexOf("--model") + 1]), ["sonnet", "opus", "claude-haiku-5-5"]);
  for (const c of calls) assert.ok(!c.argv.some((a) => SAFETY_FLAGS.test(a)), `unexpected flag in ${c.argv.join(" ")}`);
});

test("Claude CLI: an error result, a crash, bad output and a missing binary each reject with a clear message", async () => {
  const sel = (p: ReturnType<typeof setup>) => ({ providerId: p.claude.id, model: "sonnet" });

  let p = setup({ claude: fakeCli("claude", `console.log(JSON.stringify({ is_error: true, result: "Not logged in" }));`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, sel(p), { prompt: "x" }), /Not logged in/);

  p = setup({ claude: fakeCli("claude2", `process.stderr.write("boom"); process.exit(3);`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, sel(p), { prompt: "x" }), /code 3: boom/);

  p = setup({ claude: fakeCli("claude3", `console.log("not json");`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, sel(p), { prompt: "x" }), SyntaxError);

  p = setup({ claude: join(tmp, "does-not-exist") });
  await assert.rejects(p.providers.run(LOCAL_OWNER, sel(p), { prompt: "x" }), /was not found/);
});

test("Codex CLI: hidden models are dropped from the real catalog shape", async () => {
  const codex = fakeCodex();
  const p = setup({ codex: codex.path });
  assert.deepEqual(await p.providers.listModels(LOCAL_OWNER, p.codex.id), [
    { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", contextLength: 500000 },
    { id: "gpt-6.2-astra", name: "GPT-6.2-Astra", contextLength: 272000 },
  ]);
  assert.deepEqual(codex.calls()[0]!.argv, ["debug", "models"]);
  assert.throws(() => parseCodexModels({ nope: 1 }), /no models list/);
});

test("Codex CLI: run passes the model, prompt and workspace, returns the final message, and sets no safety flag", async () => {
  const codex = fakeCodex();
  const p = setup({ codex: codex.path });
  const workspace = join(tmp, "workspace");
  mkdirSync(workspace);

  for (const model of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
    const out = await p.providers.run(LOCAL_OWNER, { providerId: p.codex.id, model }, { prompt: "fix the bug", cwd: workspace });
    assert.equal(out.text, `codex says: ${model}`);
  }
  const calls = codex.calls();
  assert.deepEqual(calls.map((c) => c.argv.slice(0, 3)), [["exec", "-m", "gpt-6.2-sol"], ["exec", "-m", "gpt-6.2-astra"]]);
  for (const c of calls) {
    assert.equal(c.stdin, "fix the bug");
    assert.equal(c.cwd, realpathSync(workspace));
    assert.ok(!c.argv.some((a) => SAFETY_FLAGS.test(a)), `unexpected flag in ${c.argv.join(" ")}`);
  }
});

test("Codex CLI: a non-zero exit shows the CLI's own message, and a run with no final message fails", async () => {
  let p = setup({ codex: fakeCli("codex", `process.stderr.write("Not inside a trusted directory"); process.exit(1);`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.codex.id, model: "m" }, { prompt: "x" }), /trusted directory/);

  p = setup({ codex: fakeCli("codex2", `// exits 0 and writes nothing`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.codex.id, model: "m" }, { prompt: "x" }), /without a final message/);
});

test("the router sends each selection to its own provider and only the owner's providers resolve", async () => {
  const claude = fakeClaude();
  const codex = fakeCodex();
  const p = setup({ claude: claude.path, codex: codex.path });
  const run = (providerId: typeof p.claude.id, model: string, owner = LOCAL_OWNER) =>
    p.providers.run(owner, { providerId, model }, { prompt: "hi" }).then((r) => r.text);

  // One bot moving between providers and models in turn.
  assert.equal(await run(p.openrouter.id, "stepfun/step-5"), "reply from stepfun/step-5");
  assert.equal(await run(p.claude.id, "opus"), "claude says: opus");
  assert.equal(await run(p.codex.id, "gpt-6.2-sol"), "codex says: gpt-6.2-sol");
  assert.equal(await run(p.claude.id, "haiku"), "claude says: haiku");
  assert.equal(seen.length, 1);
  assert.equal(claude.calls().length, 2);
  assert.equal(codex.calls().length, 1);

  await assert.rejects(run(p.claude.id, "opus", BOB), /no provider/);
  await assert.rejects(p.providers.listModels(BOB, p.openrouter.id), /no provider/);
  await assert.rejects(run(p.claude.id, "  "), /model is required/);
  assert.equal(seen.length, 1, "nothing was sent for the rejected calls");
});

test("an abort signal stops a running CLI and a pending OpenRouter request", async () => {
  const p = setup({ claude: fakeCli("claude", `setTimeout(() => {}, 30000);`).path });
  const ac = new AbortController();
  const started = Date.now();
  const pending = p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" }, { prompt: "x", signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(pending, /abort/i);
  assert.ok(Date.now() - started < 5000, "the CLI should have been killed, not waited for");

  const aborted = AbortSignal.abort();
  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.openrouter.id, model: "m" }, { prompt: "x", signal: aborted }), /abort/i);
});
