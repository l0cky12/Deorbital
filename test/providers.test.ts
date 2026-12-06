import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { claudeDriver, effortLevels } from "../src/providers/claude.ts";
import { parseModels as parseCodexModels } from "../src/providers/codex.ts";
import { KeyRejected, openRouterDriver } from "../src/providers/openrouter.ts";
import { CatalogUnavailable, NeedsKey, createProviders } from "../src/providers/providers.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const API_KEY = "sk-or-v1-PLAINTEXT-MARKER-0123456789abcdef";
const BOB = "bob" as OwnerId;
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");
// Any flag that decides what the CLI may do. The drivers must leave all of these to the CLI itself.
const SAFETY_FLAGS = /permission|sandbox|approval|bypass|dangerous|yolo|full-auto|allowed|tools|skip-git|trust/i;

let tmp: string;
let server: Server;
let seen: { method: string; url: string; auth?: string; apiKey?: string; body: string }[];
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
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, apiKey: req.headers["x-api-key"] as string | undefined, body });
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
function fakeCli(name: string, body: string): { path: string; calls: () => { argv: string[]; stdin: string; cwd: string; keys: { anthropic?: string; codex?: string; openai?: string } }[] } {
  const path = join(tmp, name);
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
fs.appendFileSync(__filename + ".log", JSON.stringify({ argv, stdin, cwd: process.cwd(), keys: { anthropic: process.env.ANTHROPIC_API_KEY, codex: process.env.CODEX_API_KEY, openai: process.env.OPENAI_API_KEY } }) + "\\n");
${body}
`,
  );
  chmodSync(path, 0o755);
  const log = `${path}.log`;
  return { path, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}

const fakeClaude = () =>
  fakeCli(
    "claude",
    `if (argv[0] === "--help") { console.log("  --effort <level>   Effort level\\n                     (low, medium, high, xhigh, max)"); process.exit(0); }
console.log(JSON.stringify({ type: "result", is_error: false, result: "claude says: " + argv[argv.indexOf("--model") + 1] }));`,
  );
const fakeCodex = () =>
  fakeCli(
    "codex",
    `if (argv[0] === "--version") { console.log("codex-cli 0.173.0"); process.exit(0); }
if (argv[0] === "debug") { process.stdout.write(${JSON.stringify(fixture("codex-models.json"))}); process.exit(0); }
if (argv[0] === "exec" && !argv.includes("--skip-git-repo-check")) { process.stderr.write("Not inside a trusted directory and --skip-git-repo-check was not specified."); process.exit(1); }
fs.writeFileSync(argv[argv.indexOf("-o") + 1], "codex says: " + argv[argv.indexOf("-m") + 1]);`,
  );

let dbCount = 0;
function setup(cli: { claude?: string; codex?: string } = {}) {
  const db = openDb(join(tmp, `app-${dbCount++}.db`));
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const port = (server.address() as AddressInfo).port;
  const providers = createProviders(db, vault, {
    openRouter: { baseUrl: `http://127.0.0.1:${port}` },
    keyCheck: { anthropicBaseUrl: `http://127.0.0.1:${port}`, openaiBaseUrl: `http://127.0.0.1:${port}` },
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
    listed: true,
    efforts: [],
    defaultEffort: null,
  });
  assert.ok(models.every((m) => typeof m.id === "string" && typeof m.name === "string" && typeof m.contextLength === "number"));
  assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [["GET", "/models", `Bearer ${API_KEY}`]]);
});

test("OpenRouter: malformed list entries are dropped and a missing context length becomes null", async () => {
  respond = () => ({ status: 200, json: { data: [{ id: "a/b", name: "AB" }, { name: "no id" }, null, { id: "c/d", context_length: 8 }] } });
  const { providers, openrouter } = setup();
  assert.deepEqual(await providers.listModels(LOCAL_OWNER, openrouter.id), [
    { id: "a/b", name: "AB", contextLength: null, listed: true, efforts: [], defaultEffort: null },
    { id: "c/d", name: "c/d", contextLength: 8, listed: true, efforts: [], defaultEffort: null },
  ]);

  respond = () => ({ status: 200, json: { nope: true } });
  await assert.rejects(providers.listModels(LOCAL_OWNER, openrouter.id), /no data list/);
});

test("OpenRouter: each call carries its own model, so switching models needs no other change", async () => {
  const { providers, openrouter } = setup();
  const a = await providers.run(LOCAL_OWNER, { providerId: openrouter.id, model: "stepfun/step-5" }, { prompt: "hi" }, { botId: "test-bot" });
  const b = await providers.run(LOCAL_OWNER, { providerId: openrouter.id, model: "openai/other" }, { prompt: "hi" }, { botId: "test-bot" });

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
  const err = await providers.run(LOCAL_OWNER, sel, { prompt: "hi" }, { botId: "test-bot" }).catch((e: Error) => e);
  assert.match((err as Error).message, /401.*No auth credentials found/);
  assert.ok(!(err as Error).message.includes(API_KEY));

  respond = () => ({ status: 200, json: { error: { message: "provider down" } } });
  await assert.rejects(providers.run(LOCAL_OWNER, sel, { prompt: "hi" }, { botId: "test-bot" }), /provider down/);

  respond = () => ({ status: 200, json: { choices: [{ message: { content: null } }] } });
  await assert.rejects(providers.run(LOCAL_OWNER, sel, { prompt: "hi" }, { botId: "test-bot" }), /no text/);
});

test("Claude CLI: the list comes from the code, only the effort levels come from the CLI, and run passes the model, prompt and workspace", async () => {
  const claude = fakeClaude();
  const p = setup({ claude: claude.path });
  const workspace = join(tmp, "workspace");
  mkdirSync(workspace);

  const models = await p.providers.listModels(LOCAL_OWNER, p.claude.id);
  assert.deepEqual(models.map((m) => m.id), ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "opus", "sonnet", "haiku"]);
  assert.deepEqual(models[0]!.efforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(claude.calls().map((c) => c.argv), [["--version"], ["--help"]], "the version check and the help are all the list starts");

  const out = await p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" }, { prompt: "write a haiku", cwd: workspace }, { botId: "test-bot" });
  assert.equal(out.text, "claude says: sonnet");
  const call = claude.calls().at(-1);
  assert.deepEqual(call!.argv, ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", "sonnet"]);
  assert.equal(call!.stdin, "write a haiku");
  assert.equal(call!.cwd, realpathSync(workspace));
});

test("Claude CLI: a help that will not run costs the effort levels, not the model list", async () => {
  const p = setup({ claude: fakeCli("claude-nohelp", `if (argv[0] === "--help") { process.stderr.write("boom"); process.exit(2); }\nconsole.log("2.1.334 (Claude Code)");`).path });
  const models = await p.providers.listModels(LOCAL_OWNER, p.claude.id);
  assert.equal(models.length, 7);
  assert.ok(models.every((m) => m.efforts.length === 0));
});

test("Claude CLI: the effort levels are read from the --effort entry alone", () => {
  const help = (middle: string) => `Options:\n  --debug [filter]     Debug mode (api, hooks)\n${middle}  --other <mode>       Something else\n                       (auto, manual)\n`;
  assert.deepEqual(effortLevels(help("  --effort <level>     Effort level for the current session\n                       (low, medium, high)\n")), ["low", "medium", "high"]);
  assert.deepEqual(effortLevels(help("  --effort <level>     Effort level for the current session\n")), [], "no levels of its own, and none borrowed from the next option");
  assert.deepEqual(effortLevels(help("")), []);
  assert.deepEqual(effortLevels(""), []);
});

test("Claude CLI: a help that hangs costs the effort levels after its own deadline, and the caller's stop still stops it", async () => {
  const hang = fakeCli("claude-hang", `if (argv[0] === "--help") setInterval(() => {}, 1000); else console.log("2.1.334 (Claude Code)");`);
  const models = await claudeDriver(hang.path, 100).listModels();
  assert.equal(models.length, 7);
  assert.ok(models.every((m) => m.efforts.length === 0));

  const stop = new AbortController();
  const pending = claudeDriver(hang.path, 60_000).listModels(stop.signal);
  setTimeout(() => stop.abort(), 100);
  await assert.rejects(pending, { name: "AbortError" });
});

/** A help that installs a SIGTERM handler, says so in a `.ready` file, notes the signal in a `.sigterm` file, and lives until 2.5 s. */
const stubbornHelp = () =>
  fakeCli(
    "claude-stubborn",
    `if (argv[0] === "--help") {
  process.on("SIGTERM", () => fs.writeFileSync(__filename + ".sigterm", "1"));
  fs.writeFileSync(__filename + ".ready", "1");
  setTimeout(() => process.exit(0), 2500);
  setInterval(() => {}, 1000);
} else console.log("2.1.334 (Claude Code)");`,
  );
const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 20));
};

test("Claude CLI: a help that is slow to die does not hold the catalog past its deadline", async () => {
  const cli = stubbornHelp();
  const started = Date.now();
  const models = await claudeDriver(cli.path, 700).listModels();
  const took = Date.now() - started;

  assert.ok(existsSync(cli.path + ".ready"), "the help was up and ignoring the signal when the deadline passed");
  assert.ok(took < 1500, `took ${took} ms, and the help lives for 2500`);
  assert.ok(models.every((m) => m.efforts.length === 0));
  await until(() => existsSync(cli.path + ".sigterm"));
  assert.ok(existsSync(cli.path + ".sigterm"), "the deadline asked the process to stop");
});

test("Claude CLI: a caller that stops the list gets a rejection at once, even from a help that ignores the stop", async () => {
  const cli = stubbornHelp();
  const stop = new AbortController();
  const pending = claudeDriver(cli.path, 60_000).listModels(stop.signal);
  await until(() => existsSync(cli.path + ".ready"));
  const started = Date.now();
  stop.abort();

  await assert.rejects(pending, { name: "AbortError" });
  assert.ok(Date.now() - started < 1000, "it did not wait for the process to die");
  await until(() => existsSync(cli.path + ".sigterm"));
  assert.ok(existsSync(cli.path + ".sigterm"), "the stop reached the process before its folder is removed");
});

test("Claude CLI: switching the model changes only --model, and no safety flag is ever passed", async () => {
  const claude = fakeClaude();
  const p = setup({ claude: claude.path });
  for (const model of ["sonnet", "opus", "claude-haiku-5-5"]) {
    const out = await p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model }, { prompt: "hi" }, { botId: "test-bot" });
    assert.equal(out.text, `claude says: ${model}`);
  }
  const calls = claude.calls();
  assert.deepEqual(calls.map((c) => c.argv[c.argv.indexOf("--model") + 1]), ["sonnet", "opus", "claude-haiku-5-5"]);
  for (const c of calls) assert.ok(!c.argv.some((a) => SAFETY_FLAGS.test(a)), `unexpected flag in ${c.argv.join(" ")}`);
});

test("Claude CLI: an error result, a crash, bad output and a missing binary each reject with a clear message", async () => {
  const sel = (p: ReturnType<typeof setup>) => ({ providerId: p.claude.id, model: "sonnet" });

  let p = setup({ claude: fakeCli("claude", `console.log(JSON.stringify({ type: "result", is_error: true, result: "Not logged in" }));`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, sel(p), { prompt: "x" }, { botId: "test-bot" }), /Not logged in/);

  p = setup({ claude: fakeCli("claude-exit", `console.log(JSON.stringify({ type: "system", subtype: "init" }));\nconsole.log(JSON.stringify({ type: "result", is_error: true, result: "Invalid API key" })); process.exit(1);`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, sel(p), { prompt: "x" }, { botId: "test-bot" }), /claude reported an error: Invalid API key/);

  p = setup({ claude: fakeCli("claude2", `process.stderr.write("boom"); process.exit(3);`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, sel(p), { prompt: "x" }, { botId: "test-bot" }), /code 3: boom/);

  p = setup({ claude: fakeCli("claude3", `console.log("not json");`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, sel(p), { prompt: "x" }, { botId: "test-bot" }), /claude returned no result text/);

  p = setup({ claude: join(tmp, "does-not-exist") });
  await assert.rejects(p.providers.run(LOCAL_OWNER, sel(p), { prompt: "x" }, { botId: "test-bot" }), /was not found/);
});

test("Claude CLI: the reply streams as the CLI writes it, a subagent's words stay out, and the stored text and usage come from the result", async () => {
  const go = join(tmp, "go");
  const claude = fakeCli(
    "claude-stream",
    `const out = (o) => console.log(JSON.stringify(o));
const ev = (event, parent = null) => out({ type: "stream_event", event, parent_tool_use_id: parent });
const say = (text, parent) => ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }, parent);
(async () => {
  out({ type: "system", subtype: "init" });
  ev({ type: "message_start" });
  say("Let me look.");
  ev({ type: "message_start" }, "toolu_1");
  say("a subagent's words", "toolu_1");
  ev({ type: "message_start" });
  say("The answer");
  for (let i = 0; !fs.existsSync(${JSON.stringify(go)}); i++) {
    if (i === 500) { process.stderr.write("the first words never reached the caller"); process.exit(9); }
    await new Promise((r) => setTimeout(r, 10));
  }
  say(" is 4.");
  out({ type: "result", subtype: "success", is_error: false, result: "The answer is 4.", total_cost_usd: 0.5, usage: { input_tokens: 3, cache_read_input_tokens: 2, output_tokens: 4 } });
})();`,
  );
  const p = setup({ claude: claude.path });
  const pieces: string[] = [];
  const onText = (c: string) => {
    pieces.push(c);
    if (c.endsWith("The answer")) writeFileSync(go, ""); // the CLI writes the rest only once the first words are here
  };

  const out = await p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" }, { prompt: "hi", onText }, { botId: "test-bot" });

  assert.deepEqual(pieces, ["Let me look.", "\n\nThe answer", " is 4."]);
  assert.equal(out.text, "The answer is 4.");
  assert.deepEqual(out.usage, { inputTokens: 5, outputTokens: 4, costUsd: 0.5 });
});

test("Codex CLI: the real catalog keeps the models Codex hides, marked, with each model's efforts", async () => {
  const codex = fakeCodex();
  const p = setup({ codex: codex.path });
  const models = await p.providers.listModels(LOCAL_OWNER, p.codex.id);
  assert.equal(models.length, 14);
  assert.deepEqual(models.filter((m) => !m.listed).map((m) => m.id), ["gpt-daybreak-blue-latest", "gpt-daybreak-red-latest", "codex-auto-review"]);
  assert.deepEqual(models[0], { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", contextLength: 500000, listed: true, efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" });
  assert.deepEqual(codex.calls().map((c) => c.argv), [["--version"], ["debug", "models"]]);
  assert.throws(() => parseCodexModels({ nope: 1 }), /no models list/);
});

test("Codex CLI: run works in a plain workspace folder, passes the model, prompt and workspace, and sets no sandbox or approval flag", async () => {
  const codex = fakeCodex();
  const p = setup({ codex: codex.path });
  const workspace = join(tmp, "workspace");
  mkdirSync(workspace);

  for (const model of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
    const out = await p.providers.run(LOCAL_OWNER, { providerId: p.codex.id, model }, { prompt: "fix the bug", cwd: workspace }, { botId: "test-bot" });
    assert.equal(out.text, `codex says: ${model}`);
  }
  const calls = codex.calls();
  assert.deepEqual(calls.map((c) => c.argv.slice(0, 3)), [["exec", "-m", "gpt-6.2-sol"], ["exec", "-m", "gpt-6.2-astra"]]);
  for (const c of calls) {
    assert.equal(c.stdin, "fix the bug");
    assert.equal(c.cwd, realpathSync(workspace));
    assert.ok(c.argv.includes("--skip-git-repo-check"));
    assert.ok(!c.argv.some((a) => a !== "--skip-git-repo-check" && SAFETY_FLAGS.test(a)), `unexpected flag in ${c.argv.join(" ")}`);
  }
});

test("Codex CLI: a non-zero exit shows the CLI's own message, and a run with no final message fails", async () => {
  let p = setup({ codex: fakeCli("codex", `process.stderr.write("Not inside a trusted directory"); process.exit(1);`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.codex.id, model: "m" }, { prompt: "x" }, { botId: "test-bot" }), /trusted directory/);

  p = setup({ codex: fakeCli("codex2", `// exits 0 and writes nothing`).path });
  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.codex.id, model: "m" }, { prompt: "x" }, { botId: "test-bot" }), /without a final message/);
});

test("the router sends each selection to its own provider and only the owner's providers resolve", async () => {
  const claude = fakeClaude();
  const codex = fakeCodex();
  const p = setup({ claude: claude.path, codex: codex.path });
  const run = (providerId: typeof p.claude.id, model: string, owner = LOCAL_OWNER) =>
    p.providers.run(owner, { providerId, model }, { prompt: "hi" }, { botId: "test-bot" }).then((r) => r.text);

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
  const pending = p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" }, { prompt: "x", signal: ac.signal }, { botId: "test-bot" });
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(pending, /abort/i);
  assert.ok(Date.now() - started < 5000, "the CLI should have been killed, not waited for");

  const aborted = AbortSignal.abort();
  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.openrouter.id, model: "m" }, { prompt: "x", signal: aborted }, { botId: "test-bot" }), /abort/i);
});

const delta = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;

/** A one-off OpenRouter stand-in whose handler controls exactly what is written and when. */
async function withSse(
  handler: (res: ServerResponse, body: string) => Promise<void> | void,
  use: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => void handler(res, body));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    await use(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
  } finally {
    await new Promise((r) => srv.close(r));
  }
}
const sse = (res: ServerResponse) => res.writeHead(200, { "Content-Type": "text/event-stream" });

test("OpenRouter streaming: pieces reach onText while the reply is still being written, even when a network write splits a line", async () => {
  let release!: () => void;
  const firstPieceSeen = new Promise<void>((r) => (release = r));
  let requestBody = "";

  await withSse(
    async (res, body) => {
      requestBody = body;
      sse(res);
      res.write(": OPENROUTER PROCESSING\n\n");
      res.write(delta("Hel"));
      await firstPieceSeen; // a driver that buffers until the end would wait here forever
      const second = delta("lo");
      res.write(second.slice(0, 12));
      await new Promise((r) => setTimeout(r, 20));
      res.write(second.slice(12) + "data: [DONE]\n\n");
      res.end();
    },
    async (baseUrl) => {
      const pieces: string[] = [];
      const out = await openRouterDriver({ apiKey: "k", baseUrl }).run({
        model: "m",
        prompt: "hi",
        signal: AbortSignal.timeout(3000),
        onText: (p) => {
          pieces.push(p);
          release();
        },
      });
      assert.deepEqual(pieces, ["Hel", "lo"]);
      assert.equal(out.text, "Hello");
      assert.deepEqual(JSON.parse(requestBody), { model: "m", messages: [{ role: "user", content: "hi" }], stream: true });
    },
  );
});

test("OpenRouter streaming: a mid-stream error, a non-JSON event, an empty stream and a failed status each reject clearly", async () => {
  const run = (baseUrl: string) => openRouterDriver({ apiKey: "k", baseUrl }).run({ model: "m", prompt: "hi", onText: () => {} });

  await withSse((res) => { sse(res); res.write(delta("partial")); res.end(`data: ${JSON.stringify({ error: { message: "overloaded" } })}\n\n`); }, async (u) => {
    await assert.rejects(run(u), /overloaded/);
  });
  await withSse((res) => { sse(res); res.end("data: {oops\n\n"); }, async (u) => {
    await assert.rejects(run(u), /not JSON/);
  });
  await withSse((res) => { sse(res); res.end("data: [DONE]\n\n"); }, async (u) => {
    await assert.rejects(run(u), /no text/);
  });
  await withSse((res) => { res.writeHead(429, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "slow down" } })); }, async (u) => {
    await assert.rejects(run(u), /429.*slow down/);
  });
  await withSse((res) => { res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "bad model" } })); }, async (u) => {
    await assert.rejects(run(u), /bad model/);
  });
});

test("OpenRouter streaming: a plain JSON reply is still delivered to onText as one piece", async () => {
  await withSse((res) => { res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "whole" } }] })); }, async (baseUrl) => {
    const pieces: string[] = [];
    const out = await openRouterDriver({ apiKey: "k", baseUrl }).run({ model: "m", prompt: "hi", onText: (p) => pieces.push(p) });
    assert.deepEqual([pieces, out.text], [["whole"], "whole"]);
  });
});

test("a Claude CLI that streams no text, and the Codex CLI, call onText once with the whole reply", async () => {
  const claude = fakeClaude();
  const codex = fakeCodex();
  const p = setup({ claude: claude.path, codex: codex.path });
  for (const [providerId, model, expected] of [
    [p.claude.id, "sonnet", "claude says: sonnet"],
    [p.codex.id, "gpt-6.2-sol", "codex says: gpt-6.2-sol"],
  ] as const) {
    const pieces: string[] = [];
    const out = await p.providers.run(LOCAL_OWNER, { providerId, model }, { prompt: "hi", onText: (c) => pieces.push(c) }, { botId: "test-bot" });
    assert.deepEqual([pieces, out.text], [[expected], expected]);
  }
});

test("OpenRouter key check: a good key passes, a bad key is rejected as such, and other trouble is not blamed on the key", async () => {
  const { providers } = setup();

  respond = () => ({ status: 200, json: { data: { label: "sk-or-v1-abc...xyz" } } });
  await providers.verifyKey("openrouter", API_KEY);
  assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [["GET", "/key", `Bearer ${API_KEY}`]]);

  for (const status of [401, 403]) {
    respond = () => ({ status, json: { error: { message: "User not found.", code: status } } });
    const err = await providers.verifyKey("openrouter", API_KEY).catch((e: Error) => e);
    assert.ok(err instanceof KeyRejected);
    assert.ok(!(err as Error).message.includes(API_KEY), "the message never repeats the key");
  }

  respond = () => ({ status: 500, json: { error: { message: "boom" } } });
  const outage = await providers.verifyKey("openrouter", API_KEY).catch((e: Error) => e);
  assert.ok(outage instanceof Error && !(outage instanceof KeyRejected));

  await new Promise((r) => server.close(r));
  const down = await providers.verifyKey("openrouter", API_KEY).catch((e: Error) => e);
  assert.ok(down instanceof Error && !(down instanceof KeyRejected), "an unreachable OpenRouter is not a bad key");
  server = createServer(); // afterEach closes it
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});

test("Claude and Codex key check: the shape is checked first, then the provider's free model list, and only a 401 or 403 blames the key", async () => {
  const { providers } = setup();
  const CLAUDE_KEY = "sk-ant-api03-CLAUDE-MARKER-0123456789wxyz";
  const CODEX_KEY = "sk-proj-CODEX-MARKER-0123456789klmn";

  respond = () => ({ status: 200, json: { data: [] } });
  await providers.verifyKey("claude_cli", CLAUDE_KEY);
  await providers.verifyKey("codex_cli", CODEX_KEY);
  assert.deepEqual(seen.map((s) => [s.method, s.url, s.apiKey, s.auth]), [
    ["GET", "/v1/models?limit=1", CLAUDE_KEY, undefined],
    ["GET", "/v1/models", undefined, `Bearer ${CODEX_KEY}`],
  ]);

  for (const [kind, key] of [["claude_cli", CLAUDE_KEY], ["codex_cli", CODEX_KEY]] as const) {
    for (const status of [401, 403]) {
      respond = () => ({ status, json: { error: { message: "nope" } } });
      const err = await providers.verifyKey(kind, key).catch((e: Error) => e);
      assert.ok(err instanceof KeyRejected, `${kind} ${status}`);
      assert.ok(!(err as Error).message.includes(key));
    }
    respond = () => ({ status: 500, json: {} });
    const outage = await providers.verifyKey(kind, key).catch((e: Error) => e);
    assert.ok(outage instanceof Error && !(outage instanceof KeyRejected), `${kind}: an outage is not a bad key`);
  }

  seen.length = 0;
  for (const [kind, key] of [["claude_cli", CODEX_KEY], ["codex_cli", CLAUDE_KEY], ["claude_cli", "sk-ant-short"], ["codex_cli", "hello world"]] as const) {
    const err = await providers.verifyKey(kind, key).catch((e: Error) => e);
    assert.ok(err instanceof KeyRejected, `${kind} ${key}`);
    assert.ok(!(err as Error).message.includes(key));
  }
  assert.deepEqual(seen, [], "a key of the wrong shape is never sent");
});

const lastAuth = (): string | undefined => seen.at(-1)?.auth;

/** Run `body` with these variables set in this process's environment, which a CLI started without its own env inherits. */
async function withEnv(vars: Record<string, string>, body: () => Promise<void>): Promise<void> {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    await body();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("Claude and Codex run with the stored key, which beats the machine's own login, and with the inherited environment when no key is stored", async () => {
  const claude = fakeClaude();
  const codex = fakeCodex();
  const p = setup({ claude: claude.path, codex: codex.path });
  const MACHINE = { ANTHROPIC_API_KEY: "machine-anthropic", CODEX_API_KEY: "machine-codex", OPENAI_API_KEY: "machine-openai" };
  const ask = (providerId: typeof p.claude.id, model: string) => p.providers.run(LOCAL_OWNER, { providerId, model }, { prompt: "hi" }, { botId: "b" });

  await withEnv(MACHINE, async () => {
    await ask(p.claude.id, "sonnet");
    await ask(p.codex.id, "gpt-6.2-sol");
    assert.deepEqual(claude.calls().at(-1)!.keys, { anthropic: "machine-anthropic", codex: "machine-codex", openai: "machine-openai" }, "no stored key: the CLI is left as the machine has it");
    assert.deepEqual(codex.calls().at(-1)!.keys, { anthropic: "machine-anthropic", codex: "machine-codex", openai: "machine-openai" });

    p.vault.setSecret(LOCAL_OWNER, p.claude.id, "sk-ant-api03-STORED-CLAUDE-KEY-0123456789");
    p.vault.setSecret(LOCAL_OWNER, p.codex.id, "sk-proj-STORED-CODEX-KEY-0123456789");
    await ask(p.claude.id, "sonnet");
    await ask(p.codex.id, "gpt-6.2-sol");
    assert.deepEqual(claude.calls().at(-1)!.keys, { anthropic: "sk-ant-api03-STORED-CLAUDE-KEY-0123456789", codex: "machine-codex", openai: "machine-openai" }, "Claude gets the stored key as ANTHROPIC_API_KEY and nothing else changes");
    assert.deepEqual(codex.calls().at(-1)!.keys, { anthropic: "machine-anthropic", codex: "sk-proj-STORED-CODEX-KEY-0123456789", openai: "machine-openai" }, "Codex gets the stored key as CODEX_API_KEY and nothing else changes");

    p.vault.clearSecret(LOCAL_OWNER, p.claude.id);
    p.vault.clearSecret(LOCAL_OWNER, p.codex.id);
    await ask(p.claude.id, "sonnet");
    await ask(p.codex.id, "gpt-6.2-sol");
    assert.equal(claude.calls().at(-1)!.keys.anthropic, "machine-anthropic", "a removed key puts the machine login back");
    assert.equal(codex.calls().at(-1)!.keys.codex, "machine-codex");
  });
});

test("a CLI error that repeats the stored key is cleaned before it leaves the provider", async () => {
  const KEY = "sk-ant-api03-ECHOED-KEY-0123456789abcd";
  const claude = fakeCli("claude-echo", `process.stderr.write("invalid x-api-key " + process.env.ANTHROPIC_API_KEY); process.exit(1);`);
  const p = setup({ claude: claude.path });
  p.vault.setSecret(LOCAL_OWNER, p.claude.id, KEY);
  const err = await p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" }, { prompt: "hi" }, { botId: "b" }).catch((e: Error) => e);
  assert.ok(err instanceof Error && err.message.includes("invalid x-api-key"), String(err));
  assert.ok(!`${err.message}\n${err.stack}`.includes(KEY));
});

test("an OpenRouter provider whose key was removed stays, and a run or its catalog fails with a message that says to add one, without calling OpenRouter", async () => {
  const { providers, vault, openrouter } = setup();
  assert.equal(vault.clearSecret(LOCAL_OWNER, openrouter.id), true);
  seen.length = 0;

  const run = await providers.run(LOCAL_OWNER, { providerId: openrouter.id, model: "m" }, { prompt: "hi" }, { botId: "b" }).catch((e: Error) => e);
  assert.ok(run instanceof NeedsKey);
  assert.match(run.message, /or has no API key\. Add one on its page in Settings\./);

  const catalog = await providers.catalog(LOCAL_OWNER, openrouter.id).catch((e: Error) => e);
  assert.ok(catalog instanceof CatalogUnavailable);
  assert.match(catalog.message, /has no API key/);
  assert.deepEqual(seen, [], "OpenRouter was never called");

  vault.setSecret(LOCAL_OWNER, openrouter.id, "sk-or-v1-NEW-KEY-0123456789abcdef");
  assert.equal((await providers.catalog(LOCAL_OWNER, openrouter.id)).models.length, 3, "adding a key brings it back");
  assert.equal(lastAuth(), "Bearer sk-or-v1-NEW-KEY-0123456789abcdef");
});
