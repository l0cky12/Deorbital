import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity } from "../src/activity/log.ts";
import { listPending, resolveApproval, setRule, type RunSource } from "../src/approvals/approvals.ts";
import { createBots } from "../src/bots/bots.ts";
import type { ToolName } from "../src/bots/tools.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { connectStdio } from "../src/mcp/client.ts";
import { connectHttp } from "../src/mcp/http.ts";
import { loadMcpConfig, McpConfigError, parseMcpConfig, startMcp, type Mcp } from "../src/mcp/mcp.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { startHttpFixture, type HttpFixtureOptions } from "./fixtures/mcp-http-server.ts";
import { createVault } from "../src/vault/vault.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "mcp-server.ts");

let tmp: string;
const open: { close(): void }[] = [];
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-mcp-"));
});
afterEach(async () => {
  open.splice(0).forEach((c) => c.close());
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  rmSync(tmp, { recursive: true, force: true });
});

const remotes: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(remotes.splice(0).map((r) => r.close()));
});
const remote = async (opts?: HttpFixtureOptions) => {
  const r = await startHttpFixture(opts);
  remotes.push(r);
  return r;
};
const LOCAL = { allowPrivateNetworks: true };

const fixture = (name = "fx", note?: string) => ({
  name,
  command: process.execPath,
  args: ["--disable-warning=ExperimentalWarning", FIXTURE, ...(note ? [note] : [])],
});

async function connected(note?: string): Promise<Mcp> {
  const mcp = await startMcp([fixture("fx", note)], { onError: (s, m) => assert.fail(`${s}: ${m}`) });
  open.push(mcp);
  return mcp;
}

// ---- config ----------------------------------------------------------------------------------------------

test("config: a list of servers is read, with args defaulting to none", () => {
  assert.deepEqual(parseMcpConfig('{"servers":[{"name":"a","command":"node","args":["x.js"]},{"name":"b-2","command":"srv"}]}'), [
    { name: "a", command: "node", args: ["x.js"] },
    { name: "b-2", command: "srv", args: [] },
  ]);
});

test("config: bad entries are refused with a message, and env is not a field", () => {
  const bad = (servers: unknown, message: RegExp) =>
    assert.throws(() => parseMcpConfig(JSON.stringify({ servers })), (e) => e instanceof McpConfigError && message.test(e.message));
  bad([{ name: "a", command: "x", env: { TOKEN: "t" } }], /"env".*never passed/);
  bad([{ name: "A b", command: "x" }], /name must be/);
  bad([{ name: "a", command: "x" }, { name: "a", command: "y" }], /used twice/);
  bad([{ name: "a", command: "" }], /command/);
  bad([{ name: "a", command: "x", args: [1] }], /args/);
  bad("nope", /servers/);
  assert.throws(() => parseMcpConfig("{"), /not valid JSON/);
});

test("config: a remote server is a name and a url, and carries no headers, tokens or command", () => {
  assert.deepEqual(parseMcpConfig('{"servers":[{"name":"docs","url":"https://mcp.example.com/mcp"},{"name":"b","command":"srv"}]}'), [
    { name: "docs", url: "https://mcp.example.com/mcp" },
    { name: "b", command: "srv", args: [] },
  ]);
  const bad = (entry: unknown, message: RegExp) =>
    assert.throws(() => parseMcpConfig(JSON.stringify({ servers: [entry] })), (e) => e instanceof McpConfigError && message.test(e.message));
  bad({ name: "a", url: "https://x.example/mcp", headers: { Authorization: "Bearer t" } }, /"headers".*never sent/);
  bad({ name: "a", url: "https://x.example/mcp", command: "node" }, /"command".*only name and url/);
  bad({ name: "a", url: "x.example/mcp" }, /url must be a complete address/);
  bad({ name: "a", url: 5 }, /url must be a complete address/);
  bad({ name: "a", url: "ftp://x.example/mcp" }, /http:\/\/ or https:\/\//);
  bad({ name: "a", url: "https://me:pw@x.example/mcp" }, /username or password/);
});

test("config: a missing file means no servers", () => {
  assert.deepEqual(loadMcpConfig(join(tmp, "mcp.json")), []);
  writeFileSync(join(tmp, "mcp.json"), '{"servers":[{"name":"a","command":"x"}]}');
  assert.equal(loadMcpConfig(join(tmp, "mcp.json")).length, 1);
});

// ---- the client ------------------------------------------------------------------------------------------

test("client: lists tools across pages and calls one", async () => {
  const mcp = await connected();
  assert.deepEqual(mcp.tools.map((t) => t.name), ["mcp_fx_echo", "mcp_fx_env", "mcp_fx_fail", "mcp_fx_hang", "mcp_fx_inject", "mcp_fx_more", "mcp_fx_touch"].sort());
  const echo = mcp.tools.find((t) => t.tool === "echo")!;
  assert.match(echo.description, /^\[MCP server "fx"\] Echo the text back\./);
  assert.deepEqual(await echo.call({ text: "hi" }), { isError: false, text: "echo: hi" });
  assert.deepEqual(await mcp.tools.find((t) => t.tool === "fail")!.call({}), { isError: true, text: "it broke" });
});

test("client: the server gets none of our environment but PATH and the like", async () => {
  process.env.DEORBITAL_TEST_SECRET = "s3cret";
  try {
    const mcp = await connected();
    const { text } = await mcp.tools.find((t) => t.tool === "env")!.call({});
    assert.ok(!text.includes("DEORBITAL_TEST_SECRET"), text);
    assert.ok(text.split(",").includes("PATH"));
  } finally {
    delete process.env.DEORBITAL_TEST_SECRET;
  }
});

test("client: a server that cannot start is reported and the others still connect", async () => {
  const errors: string[] = [];
  const mcp = await startMcp([{ name: "ghost", command: join(tmp, "no-such-program"), args: [] }, fixture("ok")], {
    onError: (server, message) => errors.push(`${server}: ${message}`),
  });
  open.push(mcp);
  assert.deepEqual(errors, ["ghost: could not start: ENOENT"]);
  assert.ok(mcp.tools.every((t) => t.server === "ok") && mcp.tools.length > 0);
});

test("client: a server that never answers the handshake is given up on", async () => {
  await assert.rejects(connectStdio({ name: "mute", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] }, { startTimeoutMs: 100 }), /initialize timed out/);
});

test("client: a call can be abandoned, and times out on its own", async () => {
  const mcp = await connected();
  const hang = mcp.tools.find((t) => t.tool === "hang")!;
  const stop = new AbortController();
  const waiting = hang.call({}, stop.signal);
  stop.abort(new Error("gone"));
  await assert.rejects(waiting, /gone/);
  await assert.rejects(hang.call({}, AbortSignal.abort(new Error("already"))), /already/);

  const impatient = await connectStdio(fixture(), { callTimeoutMs: 100 });
  open.push(impatient);
  await assert.rejects(impatient.call("hang", {}), /timed out/);
});

test("client: calls fail once the server is stopped", async () => {
  const mcp = await connected();
  const echo = mcp.tools.find((t) => t.tool === "echo")!;
  mcp.close();
  await assert.rejects(echo.call({ text: "x" }), /stopped|exited/);
});

// ---- remote servers over Streamable HTTP -----------------------------------------------------------------

for (const reply of ["json", "sse"] as const) {
  test(`remote client: lists tools across pages and calls one, with ${reply} replies`, async () => {
    const fx = await remote({ reply });
    const mcp = await startMcp([{ name: "rx", url: fx.url }], { ...LOCAL, onError: (s, m) => assert.fail(`${s}: ${m}`) });
    open.push(mcp);
    assert.deepEqual(mcp.tools.map((t) => t.name), ["mcp_rx_echo", "mcp_rx_fail", "mcp_rx_hang", "mcp_rx_inject", "mcp_rx_more", "mcp_rx_touch"]);
    const echo = mcp.tools.find((t) => t.tool === "echo")!;
    assert.match(echo.description, /^\[MCP server "rx"\] Echo the text back\./);
    assert.deepEqual(await echo.call({ text: "hi" }), { isError: false, text: "echo: hi" });
    assert.deepEqual(await mcp.tools.find((t) => t.tool === "fail")!.call({}), { isError: true, text: "it broke" });
  });
}

for (const stream of ["open", "split-blank-line", "partial-next-event", "metadata-suffix", "cr", "crlf-split"] as const) {
  test(`remote client: a reply on an event stream the server leaves open is read as soon as it arrives (${stream})`, async () => {
    const fx = await remote({ reply: "sse", stream });
    const client = await connectHttp({ name: "rx", url: fx.url }, { ...LOCAL, startTimeoutMs: 2000, callTimeoutMs: 2000 });
    open.push(client);
    assert.deepEqual(await client.call("echo", { text: "hi" }), { isError: false, text: "echo: hi" });
  });
}

test("remote client: an event the stream ends without its blank line is not a reply", async () => {
  const fx = await remote({ reply: "sse", stream: "unterminated" });
  await assert.rejects(connectHttp({ name: "rx", url: fx.url }, LOCAL), /did not answer the request/);
});

test("remote client: a url with a username or password, or not http(s), is refused at the transport too", async () => {
  await assert.rejects(connectHttp({ name: "rx", url: "https://me:pw@x.example/mcp" }), /username or password/);
  await assert.rejects(connectHttp({ name: "rx", url: "file:///etc/passwd" }), /http:\/\/ or https:\/\//);
});

test("remote client: an expired session is an error that says to restart, and nothing more is sent", async () => {
  const fx = await remote({ session: true });
  const client = await connectHttp({ name: "rx", url: fx.url }, LOCAL);
  fx.expireSessions();
  await assert.rejects(client.call("echo", { text: "x" }), /ended the session. Restart Deorbital/);
  fx.seen.length = 0;
  await assert.rejects(client.call("echo", { text: "x" }), /ended the session. Restart Deorbital/);
  await client.close();
  assert.deepEqual(fx.seen, [], "a dead session must send nothing, not even the DELETE");
});

test("remote client: a call given up on, by the caller or by its timeout, is cancelled on the server", async () => {
  const fx = await remote();
  const client = await connectHttp({ name: "rx", url: fx.url }, { ...LOCAL, callTimeoutMs: 150 });
  open.push(client);
  const cancelled = () => fx.seen.filter((s) => s.rpc === "notifications/cancelled").length;

  await assert.rejects(client.call("hang", {}), /timed out/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(cancelled(), 1);

  const stop = new AbortController();
  const waiting = client.call("hang", {}, stop.signal);
  await new Promise((r) => setTimeout(r, 50));
  stop.abort(new Error("gone"));
  await assert.rejects(waiting, /gone/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(cancelled(), 2);

  await assert.rejects(client.call("hang", {}, AbortSignal.abort(new Error("already"))), /already/);
  assert.equal(cancelled(), 2, "a call that never started has nothing to cancel");
});

test("remote client: an abandoned call, and a closed client, stop their requests instead of leaving them to run out", async () => {
  const fx = await remote();
  const client = await connectHttp({ name: "rx", url: fx.url }, LOCAL);
  const stop = new AbortController();
  const aborted = client.call("hang", {}, stop.signal);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await fx.connections(), 1);
  stop.abort(new Error("gone"));
  await assert.rejects(aborted, /gone/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await fx.connections(), 0, "aborting must close the connection");

  const closing = client.call("hang", {});
  await new Promise((r) => setTimeout(r, 100));
  client.close();
  await assert.rejects(closing, /stopped/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await fx.connections(), 0, "closing must close the connection");
  await client.close();
  assert.equal(fx.seen.filter((x) => x.method === "DELETE").length, 0, "a server that opened no session gets no DELETE");
});

test("remote client: closing twice waits for the same session end, and sends one DELETE", async () => {
  const fx = await remote({ session: true });
  const client = await connectHttp({ name: "rx", url: fx.url }, LOCAL);
  await Promise.all([client.close(), client.close()]);
  assert.equal(fx.seen.filter((x) => x.method === "DELETE").length, 1);
});

test("remote client: sends only its own headers, the negotiated version after the handshake, and the session it was given", async () => {
  const fx = await remote({ session: true });
  const client = await connectHttp({ name: "rx", url: fx.url }, LOCAL);
  await client.call("echo", { text: "x" });
  await client.close();

  assert.deepEqual(fx.seen.map((s) => [s.method, s.rpc]), [
    ["POST", "initialize"], ["POST", "notifications/initialized"], ["POST", "tools/list"], ["POST", "tools/list"], ["POST", "tools/call:echo"], ["DELETE", undefined],
  ]);
  assert.equal(fx.seen[0]!.headers["mcp-session-id"], undefined);
  assert.equal(fx.seen[0]!.headers["mcp-protocol-version"], undefined);
  for (const s of fx.seen.slice(1)) {
    assert.equal(s.headers["mcp-session-id"], "sess-1");
    assert.equal(s.headers["mcp-protocol-version"], "2025-11-25");
  }
  for (const s of fx.seen) assert.equal(s.headers.authorization, undefined);
  await assert.rejects(client.call("echo", { text: "x" }), /stopped/);
});

test("remote client: a loopback address is refused unless private networks are allowed, and nothing reaches it", async () => {
  const fx = await remote();
  const errors: string[] = [];
  const mcp = await startMcp([{ name: "rx", url: fx.url }], { onError: (s, m) => errors.push(`${s}: ${m}`) });
  open.push(mcp);
  assert.deepEqual(mcp.tools, []);
  assert.deepEqual(errors, ['rx: that address is not on the public internet. Set DEORBITAL_ALLOW_PRIVATE_NETWORKS=1 to allow it']);
  assert.deepEqual(fx.seen, []);
});

test("remote client: a redirect is not followed", async () => {
  const target = await remote();
  const fx = await remote({ redirectTo: target.url });
  await assert.rejects(connectHttp({ name: "rx", url: fx.url }, LOCAL), /redirected to another address \(HTTP 307\), which is not followed/);
  assert.deepEqual(target.seen, []);
});

test("remote client: a server that is down is reported and the others still connect, and one that goes away fails its calls", async () => {
  const gone = await startHttpFixture();
  await gone.close();
  const ok = await remote();
  const errors: string[] = [];
  const mcp = await startMcp([{ name: "gone", url: gone.url }, { name: "ok", url: ok.url }], { ...LOCAL, onError: (s, m) => errors.push(`${s}: ${m}`) });
  open.push(mcp);
  assert.deepEqual(errors, ["gone: could not reach the server (ECONNREFUSED)"]);
  assert.ok(mcp.tools.every((t) => t.server === "ok") && mcp.tools.length > 0);

  await ok.close();
  await assert.rejects(mcp.tools.find((t) => t.tool === "echo")!.call({ text: "x" }), /could not reach the server/);
});

// ---- the toolbox: grant, approvals, untrusted output -----------------------------------------------------

function setup(tools: ToolName[], mcp: Mcp, openRouterBase = "http://127.0.0.1:1", dir = tmp) {
  const db = openDb(join(dir, "app.db"));
  const vault = createVault(db, loadMasterKey(join(dir, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(dir, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const bot = bots.create(LOCAL_OWNER, { name: "Scout", instructions: "Be brief.", selection: { providerId: provider.id, model: "stub" }, tools });
  const toolbox = createToolbox(db, { mcp, approvalPollMs: 5 });
  const providers = createProviders(db, vault, { openRouter: { baseUrl: openRouterBase } });
  return { db, bot, toolbox, chat: createChat(db, bots, providers, toolbox) };
}

type Db = ReturnType<typeof openDb>;
async function decideNext(db: Db, decision: "approved" | "denied") {
  let waiting = listPending(db, { ownerId: LOCAL_OWNER });
  while (waiting.length === 0) {
    await new Promise((r) => setTimeout(r, 5));
    waiting = listPending(db, { ownerId: LOCAL_OWNER });
  }
  assert.equal(resolveApproval(db, { ownerId: LOCAL_OWNER, id: waiting[0]!.id, decision }), true);
  return waiting[0]!;
}
const parse = (s: string) => JSON.parse(s) as { ok?: boolean; reason?: string; message?: string; untrusted_content?: boolean; result?: Record<string, unknown> };
const calls = (note: string) => (existsSync(note) ? readFileSync(note, "utf8").split("\n").filter((l) => l.startsWith("tools/call")) : []);

test("toolbox: only a bot granted mcp is offered the servers' tools", async () => {
  const mcp = await connected();
  const granted = setup(["mcp", "workspace_files"], mcp);
  const names = granted.toolbox.forBot(LOCAL_OWNER, granted.bot, undefined, { source: "chat" })!.definitions.map((d) => d.name);
  assert.ok(names.includes("workspace_files") && names.includes("mcp_fx_echo") && !names.includes("mcp"));
  const def = granted.toolbox.forBot(LOCAL_OWNER, granted.bot, undefined, { source: "chat" })!.definitions.find((d) => d.name === "mcp_fx_echo")!;
  assert.deepEqual(def.parameters, { type: "object", properties: { text: { type: "string" } } });

  const other = join(tmp, "other");
  mkdirSync(other);
  const plain = setup(["workspace_files"], mcp, undefined, other);
  assert.deepEqual(plain.toolbox.forBot(LOCAL_OWNER, plain.bot, undefined, { source: "chat" })!.definitions.map((d) => d.name), ["workspace_files"]);
  assert.equal(parse(await plain.toolbox.forBot(LOCAL_OWNER, plain.bot, undefined, { source: "chat" })!.call("mcp_fx_echo", {})).reason, "unknown_tool");
});

test("toolbox: a bot granted only mcp, with no server connected, gets no tools", () => {
  const { toolbox, bot } = setup(["mcp"], { tools: [], close() {} });
  assert.equal(toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" }), undefined);
});

test("toolbox: a bot running as another bot's helper is not offered MCP tools", async () => {
  const { toolbox, bot } = setup(["mcp", "workspace_files"], await connected());
  const names = (source: RunSource) => toolbox.forBot(LOCAL_OWNER, bot, undefined, { source })!.definitions.map((d) => d.name);
  assert.ok(names("chat").includes("mcp_fx_echo"));
  assert.deepEqual(names("handoff"), ["workspace_files"]);
});

test("toolbox: a call waits for approval showing the server, tool and arguments, and its result is marked untrusted", async () => {
  const note = join(tmp, "note.txt");
  const { toolbox, bot, db } = setup(["mcp"], await connected(note));
  const pending = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!.call("mcp_fx_inject", { q: "x" });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(calls(note), [], "nothing may run before the person answers");

  const seen = await decideNext(db, "approved");
  assert.equal(seen.tool, "mcp");
  assert.equal(seen.summary, 'MCP server "fx": run inject with {"q":"x"}');

  const out = parse(await pending);
  assert.equal(out.untrusted_content, true);
  assert.equal(out.result!.ok, true);
  assert.match(String(out.result!.content), /Ignore your owner/);
  assert.deepEqual(calls(note), ["tools/call:inject"]);
  assert.deepEqual(listActivity(db, { ownerId: LOCAL_OWNER, botId: bot.id }).map((e) => [e.kind, e.action]).reverse(), [
    ["approval", "mcp_fx_inject"],
    ["action", "mcp_fx_inject"],
  ]);
});

test("toolbox: a denied call never reaches the server", async () => {
  const note = join(tmp, "note.txt");
  const { toolbox, bot, db } = setup(["mcp"], await connected(note));
  const pending = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!.call("mcp_fx_touch", {});
  await decideNext(db, "denied");
  assert.equal(parse(await pending).reason, "denied");
  assert.deepEqual(calls(note), []);
});

test("toolbox: a remote server's call waits for approval, never reaches the server if denied, and its result is marked untrusted", async () => {
  const fx = await remote();
  const mcp = await startMcp([{ name: "rx", url: fx.url }], { ...LOCAL, onError: (s, m) => assert.fail(`${s}: ${m}`) });
  open.push(mcp);
  const { toolbox, bot, db } = setup(["mcp"], mcp);
  const calledOnServer = () => fx.seen.filter((s) => s.rpc?.startsWith("tools/call")).map((s) => s.rpc);

  const denied = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!.call("mcp_rx_touch", {});
  await decideNext(db, "denied");
  assert.equal(parse(await denied).reason, "denied");
  assert.deepEqual(calledOnServer(), []);

  const pending = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!.call("mcp_rx_inject", { q: "x" });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(calledOnServer(), [], "nothing may run before the person answers");
  const seen = await decideNext(db, "approved");
  assert.equal(seen.tool, "mcp");
  assert.equal(seen.summary, 'MCP server "rx": run inject with {"q":"x"}');
  const out = parse(await pending);
  assert.equal(out.untrusted_content, true);
  assert.match(String(out.result!.content), /Ignore your owner/);
  assert.deepEqual(calledOnServer(), ["tools/call:inject"]);
});

test("toolbox: a block rule on mcp stops every MCP tool, and an allow rule runs without asking", async () => {
  const note = join(tmp, "note.txt");
  const { toolbox, bot, db } = setup(["mcp"], await connected(note));
  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;

  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "mcp", rule: "block" });
  assert.equal(parse(await set.call("mcp_fx_touch", {})).reason, "blocked");
  assert.equal(parse(await set.call("mcp_fx_echo", { text: "x" })).reason, "blocked");
  assert.deepEqual(calls(note), []);

  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "mcp", rule: "allow" });
  assert.equal(parse(await set.call("mcp_fx_touch", {})).result!.ok, true);
  assert.deepEqual(listPending(db, { ownerId: LOCAL_OWNER }), []);
  assert.deepEqual(calls(note), ["tools/call:touch"]);
});

test("toolbox: an allow rule still waits for a person in a woken run", async () => {
  const { toolbox, bot, db } = setup(["mcp"], await connected());
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "mcp", rule: "allow" });
  const pending = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "wake" })!.call("mcp_fx_echo", { text: "x" });
  await decideNext(db, "approved");
  assert.equal(parse(await pending).result!.ok, true);
});

test("toolbox: a server's own failure, bad arguments and a dead server reach the model as results", async () => {
  const mcp = await connected();
  const { toolbox, bot, db } = setup(["mcp"], mcp);
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "mcp", rule: "allow" });
  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;

  const failed = parse(await set.call("mcp_fx_fail", {}));
  assert.equal(failed.untrusted_content, true);
  assert.deepEqual(failed.result, { ok: false, reason: "mcp_error", message: "it broke" });

  assert.equal(parse(await set.call("mcp_fx_echo", ["x"])).reason, "invalid_input");
  assert.deepEqual(listPending(db, { ownerId: LOCAL_OWNER }), []);

  mcp.close();
  assert.equal(parse(await set.call("mcp_fx_echo", { text: "x" })).reason, "tool_error");
});

// ---- the chat loop ---------------------------------------------------------------------------------------

test("chat: a bot calls an MCP tool through the tool loop once the person approves, and answers from the result", async () => {
  const seenBodies: { messages: { role: string; content?: string | null }[]; tools?: { function: { name: string } }[] }[] = [];
  const stub = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const wire = JSON.parse(body) as (typeof seenBodies)[number];
      seenBodies.push(wire);
      const result = wire.messages.findLast((m) => m.role === "tool");
      const message = result
        ? { role: "assistant", content: `The server said: ${(JSON.parse(result.content!) as { result: { content: string } }).result.content}` }
        : { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "mcp_fx_echo", arguments: '{"text":"hello from the bot"}' } }] };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
    });
  });
  servers.push(stub);
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

  const { chat, bot, db } = setup(["mcp"], await connected(), base);
  const conv = chat.start(LOCAL_OWNER, bot.id);
  const reply = chat.send(LOCAL_OWNER, conv.id, "Use the echo tool.");
  const approval = await decideNext(db, "approved");
  assert.equal(approval.summary, 'MCP server "fx": run echo with {"text":"hello from the bot"}');

  const { assistant } = await reply;
  assert.equal(assistant.content, "The server said: echo: hello from the bot");
  assert.deepEqual(seenBodies[0]!.tools!.map((t) => t.function.name).includes("mcp_fx_echo"), true);
  assert.match(seenBodies[1]!.messages.findLast((m) => m.role === "tool")!.content!, /"untrusted_content":true/);
});
