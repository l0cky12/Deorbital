import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { McpConfigError, startMcp, type McpRuntime } from "../src/mcp/mcp.ts";
import { createMcpServers, restoreMcpServers } from "../src/mcp/servers.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createMcpServersApi } from "../src/web/mcp-servers.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { startHttpFixture } from "./fixtures/mcp-http-server.ts";

// Remote MCP servers an owner adds from Settings (#272): kept in the database, connected while the app runs, and offered
// only to that owner's bots.

const BOB = "bob" as OwnerId;
const LOCAL = { allowPrivateNetworks: true };

let tmp: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-mcp-servers-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

const remote = async (opts: Parameters<typeof startHttpFixture>[0] = {}) => {
  const r = await startHttpFixture(opts);
  closers.push(() => r.close());
  return r;
};
const runtime = async (files: { name: string; url: string }[] = []): Promise<McpRuntime> => {
  const mcp = await startMcp(files, { ...LOCAL, startTimeoutMs: 2000, onError: () => {} });
  closers.push(() => mcp.close());
  return mcp;
};
/** An MCP endpoint that wants a sign-in: it answers every request with HTTP 401. */
async function signInServer(): Promise<string> {
  const server: Server = createServer((req, res) => {
    req.resume();
    res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource"' }).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

function build() {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const bobProvider = vault.add(BOB, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const make = (owner: OwnerId, providerId: typeof provider.id) => bots.create(owner, { name: "Scout", instructions: "Be brief.", selection: { providerId, model: "stub" }, tools: ["mcp", "workspace_files"] });
  return { db, store: createMcpServers(db), mine: make(LOCAL_OWNER, provider.id), bobs: make(BOB, bobProvider.id) };
}

/** The MCP tool names a bot is offered on its next run, with workspace_files as a marker that the set is there. */
const offered = (toolbox: ReturnType<typeof createToolbox>, owner: OwnerId, bot: ReturnType<typeof build>["mine"]) =>
  toolbox.forBot(owner, bot, undefined, { source: "chat" })!.definitions.map((d) => d.name).filter((n) => n.startsWith("mcp_") || n === "workspace_files").sort();

test("a server added while the app runs is offered on the next run, and removing it takes its tools away", async () => {
  const fx = await remote({ session: true });
  const { db, mine } = build();
  const mcp = await runtime();
  const toolbox = createToolbox(db, { mcp, approvalPollMs: 5 });
  assert.deepEqual(offered(toolbox, LOCAL_OWNER, mine), ["workspace_files"], "nothing is connected yet");

  const added = await mcp.add(LOCAL_OWNER, { name: "rx", url: fx.url });
  assert.deepEqual([added.state, added.message, added.tools], ["connected", null, 6]);
  assert.deepEqual(offered(toolbox, LOCAL_OWNER, mine), ["mcp_rx_echo", "mcp_rx_fail", "mcp_rx_hang", "mcp_rx_inject", "mcp_rx_more", "mcp_rx_touch", "workspace_files"]);
  assert.deepEqual(mcp.tools, [], "the servers of mcp.json are not touched");

  assert.equal(await mcp.remove(LOCAL_OWNER, "rx"), true);
  assert.deepEqual(offered(toolbox, LOCAL_OWNER, mine), ["workspace_files"]);
  assert.deepEqual(mcp.status(LOCAL_OWNER), []);
  assert.equal(await mcp.remove(LOCAL_OWNER, "rx"), false);
  assert.equal(fx.seen.filter((s) => s.method === "DELETE").length, 1, "the server's session was closed");
});

test("one owner's server is offered to that owner's bots and no one else's, and the file's servers go to everyone", async () => {
  const own = await remote();
  const file = await remote();
  const { db, mine, bobs } = build();
  const mcp = await runtime([{ name: "shared", url: file.url }]);
  const toolbox = createToolbox(db, { mcp, approvalPollMs: 5 });
  await mcp.add(LOCAL_OWNER, { name: "rx", url: own.url });

  assert.ok(offered(toolbox, LOCAL_OWNER, mine).includes("mcp_rx_echo"));
  assert.ok(offered(toolbox, LOCAL_OWNER, mine).includes("mcp_shared_echo"));
  assert.deepEqual(offered(toolbox, BOB, bobs).filter((n) => n.startsWith("mcp_")).every((n) => n.startsWith("mcp_shared_")), true, "Bob gets the file's server only");
  assert.deepEqual(mcp.status(BOB), []);
  assert.equal(await mcp.remove(BOB, "rx"), false, "Bob cannot remove it");
  assert.ok(offered(toolbox, LOCAL_OWNER, mine).includes("mcp_rx_echo"));
});

test("a server that is down, and one that asks for a sign-in, are reported and do not stop the others", async () => {
  const fx = await remote();
  const wantsSignIn = await signInServer();
  const mcp = await runtime();

  const [down, ok, needs] = await Promise.all([
    mcp.add(LOCAL_OWNER, { name: "down", url: "http://127.0.0.1:1/mcp" }),
    mcp.add(LOCAL_OWNER, { name: "ok", url: fx.url }),
    mcp.add(LOCAL_OWNER, { name: "wants-in", url: wantsSignIn }),
  ]);
  assert.deepEqual([down.state, down.tools], ["failed", 0]);
  assert.match(down.message!, /could not reach the server/);
  assert.deepEqual([ok.state, ok.tools], ["connected", 6]);
  assert.deepEqual([needs.state, needs.tools, needs.message], ["needs-sign-in", 0, "the server asks for a sign-in (HTTP 401)"]);
  assert.deepEqual(mcp.status(LOCAL_OWNER).map((s) => [s.name, s.state]).sort(), [["down", "failed"], ["ok", "connected"], ["wants-in", "needs-sign-in"]]);
  assert.equal(mcp.toolsFor(LOCAL_OWNER).length, 6, "only the working server's tools are offered");
});

test("a name that is bad, taken, or one of mcp.json's is refused, and a refused add leaves nothing behind", async () => {
  const fx = await remote();
  const file = await remote();
  const mcp = await runtime([{ name: "shared", url: file.url }]);

  await assert.rejects(mcp.add(LOCAL_OWNER, { name: "Bad Name", url: fx.url }), McpConfigError);
  await assert.rejects(mcp.add(LOCAL_OWNER, { name: "rx", url: "ftp://example.com/mcp" }), McpConfigError);
  await assert.rejects(mcp.add(LOCAL_OWNER, { name: "rx", url: "https://user:pw@example.com/mcp" }), McpConfigError);
  await assert.rejects(mcp.add(LOCAL_OWNER, { name: "shared", url: fx.url }), /already used by a server in mcp.json/);
  await mcp.add(LOCAL_OWNER, { name: "rx", url: fx.url });
  await assert.rejects(mcp.add(LOCAL_OWNER, { name: "rx", url: fx.url }), /already have a server named "rx"/);
  assert.deepEqual(mcp.status(LOCAL_OWNER).map((s) => s.name), ["rx"]);
  assert.equal((await mcp.add(BOB, { name: "rx", url: fx.url })).state, "connected", "another owner may use the same name");
});

test("the store keeps each owner's servers apart, refuses duplicates and bad input, and lists every owner's for startup", () => {
  const { store } = build();
  const a = store.add(LOCAL_OWNER, { name: "docs", url: "https://mcp.example.com/mcp" });
  assert.deepEqual([a.name, a.url], ["docs", "https://mcp.example.com/mcp"]);
  store.add(BOB, { name: "docs", url: "https://mcp.example.com/mcp" });

  assert.throws(() => store.add(LOCAL_OWNER, { name: "docs", url: "https://other.example.com/mcp" }), /already have a server named/);
  assert.throws(() => store.add(LOCAL_OWNER, { name: "again", url: "https://mcp.example.com/mcp" }), /already have a server at that address/);
  assert.throws(() => store.add(LOCAL_OWNER, { name: "Bad Name", url: "https://x.example.com" }), /lower-case/);
  assert.throws(() => store.add(LOCAL_OWNER, { name: "x", url: "not a url" }), /address/);
  assert.throws(() => store.add(LOCAL_OWNER, { name: "x", url: "https://u:p@x.example.com" }), /username or password/);

  assert.deepEqual(store.list(LOCAL_OWNER).map((s) => s.name), ["docs"]);
  assert.deepEqual(store.listAll().map((s) => [s.ownerId, s.name]), [[LOCAL_OWNER, "docs"], [BOB, "docs"]]);
  assert.equal(store.get(BOB, a.id), undefined);
  assert.equal(store.remove(BOB, a.id), false);
  assert.equal(store.remove(LOCAL_OWNER, a.id), true);
});

test("the API saves a server and connects it, keeps a down one with its reason, and a restart connects the saved ones again", async () => {
  const fx = await remote();
  const { db, store } = build();
  const mcp = await runtime();
  const api = createMcpServersApi({ store, mcp });

  const added = await api.add(LOCAL_OWNER, { name: "rx", url: fx.url });
  assert.deepEqual([added.name, added.state, added.tools], ["rx", "connected", 6]);
  const down = await api.add(LOCAL_OWNER, { name: "down", url: "http://127.0.0.1:1/mcp" });
  assert.deepEqual([down.state, down.tools], ["failed", 0]);
  assert.deepEqual(api.list(LOCAL_OWNER).map((s) => [s.name, s.state]), [["rx", "connected"], ["down", "failed"]]);
  assert.deepEqual(api.list(BOB), []);

  // A restart: a new running app, the same database, and every saved server connects again.
  db.close();
  const again = openDb(join(tmp, "app.db"));
  const restarted = await runtime();
  for (const s of createMcpServers(again).listAll()) await restarted.add(s.ownerId, { name: s.name, url: s.url });
  assert.deepEqual(createMcpServersApi({ store: createMcpServers(again), mcp: restarted }).list(LOCAL_OWNER).map((s) => [s.name, s.state]), [["rx", "connected"], ["down", "failed"]]);
  again.close();
});

test("the API refuses what the app refuses and keeps nothing of it, and an owner cannot remove another's server", async () => {
  const fx = await remote();
  const file = await remote();
  const { store } = build();
  const mcp = await runtime([{ name: "shared", url: file.url }]);
  const api = createMcpServersApi({ store, mcp });

  await assert.rejects(api.add(LOCAL_OWNER, { name: "shared", url: fx.url }), { status: 409 });
  assert.deepEqual(store.list(LOCAL_OWNER), [], "a server the running app refused is not kept");
  await assert.rejects(api.add(LOCAL_OWNER, { name: "Bad Name", url: fx.url }), { status: 400 });
  await assert.rejects(api.add(LOCAL_OWNER, "nope"), { status: 400 });
  await assert.rejects(api.add(LOCAL_OWNER, { name: "x" }), { status: 400 });

  const rx = await api.add(LOCAL_OWNER, { name: "rx", url: fx.url });
  await assert.rejects(api.add(LOCAL_OWNER, { name: "rx", url: fx.url }), { status: 409 });
  await assert.rejects(api.remove(BOB, rx.id), { status: 404 });
  assert.equal(mcp.status(LOCAL_OWNER).length, 1, "Bob's attempt changed nothing");
  await api.remove(LOCAL_OWNER, rx.id);
  assert.deepEqual([store.list(LOCAL_OWNER), mcp.status(LOCAL_OWNER)], [[], []]);
  await assert.rejects(api.remove(LOCAL_OWNER, rx.id), { status: 404 });
});

test("over HTTP: add a server while the app runs, list it, and remove it", async () => {
  const fx = await remote();
  const { db, store } = build();
  const mcp = await runtime();
  const web = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db, LOCAL_OWNER),
    mcpServers: createMcpServersApi({ store, mcp }),
    assets: {},
    allowedHosts: ["127.0.0.1"],
  } as unknown as WebDeps);
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (web.closeAllConnections(), web.close(r))));
  const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };

  const made = await call("POST", "/api/mcp-servers", { name: "rx", url: fx.url });
  assert.deepEqual([made.status, made.json.name, made.json.state, made.json.tools], [201, "rx", "connected", 6]);
  assert.equal((await call("POST", "/api/mcp-servers", { name: "rx", url: fx.url })).status, 409);
  assert.equal((await call("POST", "/api/mcp-servers", { name: "BAD", url: fx.url })).status, 400);
  assert.deepEqual((await call("GET", "/api/mcp-servers")).json.map((s: any) => [s.name, s.state]), [["rx", "connected"]]);
  assert.equal(mcp.toolsFor(LOCAL_OWNER).length, 6);

  assert.equal((await call("DELETE", `/api/mcp-servers/${made.json.id}`)).status, 200);
  assert.equal((await call("DELETE", `/api/mcp-servers/${made.json.id}`)).status, 404);
  assert.deepEqual([(await call("GET", "/api/mcp-servers")).json, mcp.toolsFor(LOCAL_OWNER)], [[], []]);
});

test("over HTTP: Disconnect signs the owner out of a saved server, which stays saved, and is not served without a sign-in store", async () => {
  const fx = await remote();
  const { db, store } = build();
  const mcp = await runtime();
  const signedOut: string[] = [];
  const serve = async (signOut?: (owner: OwnerId, url: string) => boolean) => {
    const web = createWebServer({
      owner: LOCAL_OWNER,
      auth: noSignIn(db, LOCAL_OWNER),
      mcpServers: createMcpServersApi({ store, mcp, signOut }),
      assets: {},
      allowedHosts: ["127.0.0.1"],
    } as unknown as WebDeps);
    await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise((r) => (web.closeAllConnections(), web.close(r))));
    const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
    return async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as any };
    };
  };
  const call = await serve((owner, url) => (signedOut.push(`${owner} ${url}`), true));

  const made = await call("POST", "/api/mcp-servers", { name: "rx", url: fx.url });
  const out = await call("POST", `/api/mcp-servers/${made.json.id}/disconnect`);
  assert.deepEqual([out.status, out.json.name, out.json.state, out.json.signedOut], [200, "rx", "connected", true], "a server with no sign-in reconnects as it was");
  assert.deepEqual(signedOut, [`${LOCAL_OWNER} ${fx.url}`]);
  assert.equal((await call("POST", "/api/mcp-servers/00000000-0000-0000-0000-000000000000/disconnect")).status, 404);
  assert.deepEqual((await call("GET", "/api/mcp-servers")).json.map((s: any) => s.name), ["rx"]);

  const without = await serve();
  assert.equal((await without("POST", `/api/mcp-servers/${made.json.id}/disconnect`)).status, 404);
});

test("at startup every saved server connects, and one that is down or asks for a sign-in is reported while the rest go on", async () => {
  const fx = await remote();
  const wantsSignIn = await signInServer();
  const { store } = build();
  store.add(LOCAL_OWNER, { name: "ok", url: fx.url });
  store.add(LOCAL_OWNER, { name: "down", url: "http://127.0.0.1:1/mcp" });
  store.add(BOB, { name: "wants-in", url: wantsSignIn });

  const mcp = await runtime();
  const reported: [string, string][] = [];
  await restoreMcpServers(store, mcp, (server, message) => reported.push([server, message]));

  assert.deepEqual(mcp.status(LOCAL_OWNER).map((s) => [s.name, s.state]).sort(), [["down", "failed"], ["ok", "connected"]]);
  assert.deepEqual(mcp.status(BOB).map((s) => [s.name, s.state]), [["wants-in", "needs-sign-in"]]);
  assert.deepEqual(reported.map(([name]) => name).sort(), ["down", "wants-in"]);
  assert.equal(mcp.toolsFor(LOCAL_OWNER).length, 6);
});
