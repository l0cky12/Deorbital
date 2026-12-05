import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import type { McpServerStatus } from "../src/mcp/mcp.ts";
import { createMcpServers } from "../src/mcp/servers.ts";
import { SignInError, type SignIn } from "../src/mcp/signin.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createMcpServersApi } from "../src/web/mcp-servers.ts";
import { createMcpSignInApi } from "../src/web/mcp-sign-in.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

// The Connect button in Settings (#273): it starts the sign-in that #271 built for a saved server, and its row says how that
// went. The sign-in itself is stubbed here; test/mcp-sign-in.test.ts runs the real one against a fixture OAuth server.

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "settings.html"), "utf8");

type Server_ = { id: string; name: string; url: string; state: McpServerStatus["state"]; message: string | null; tools: number };
type Row = { phase: "idle" | "connecting" | "failed" | "signed-in" | "disconnecting"; message?: string; clientIdNeeded?: boolean };
type View = {
  badge: { text: string; tone: string };
  tools: number | null;
  notes: { text: string; tone: string }[];
  action: "connect" | "connecting" | null;
  disconnect: "disconnect" | "disconnecting" | null;
  clientIdNeeded: boolean;
};
type Model = {
  serverView(s: Server_, row: Row): View;
  startConnect(s: Server_, clientId: string, request: (body: unknown) => Promise<{ status: number; body: unknown }>, timeoutMs?: number): Promise<{ go?: string; failed?: string; clientIdNeeded?: boolean }>;
  resultRow(servers: Server_[], result: { ok: boolean; message: string; serverUrl: string | null }): { id: string | null; row: Row };
};
/** The servers model, run as the page has it: the block between its markers, with no DOM. */
function model(): Model {
  const start = PAGE.indexOf("// servers model: start");
  const end = PAGE.indexOf("// servers model: end");
  assert.ok(start > 0 && end > start, "the page marks its servers model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ serverView, startConnect, resultRow })`, { setTimeout, clearTimeout }) as Model;
}
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

const notes: Server_ = { id: "s1", name: "notes", url: "https://notes.example.com/mcp", state: "needs-sign-in", message: "the server asks for a sign-in", tools: 0 };

test("the row's three states: connecting while the sign-in starts, connected after it, and failed with the reason in the error colours", () => {
  const m = model();
  const connecting = plain(m.serverView(notes, { phase: "connecting" }));
  assert.deepEqual([connecting.badge, connecting.action], [{ text: "Connecting…", tone: "" }, "connecting"], "Connect waits, pressed once");

  const connected = plain(m.serverView({ ...notes, state: "connected", message: null, tools: 3 }, { phase: "signed-in" }));
  assert.deepEqual(connected, { badge: { text: "Connected", tone: "ok" }, tools: 3, notes: [{ text: "Signed in. Its tools are ready for the next run.", tone: "ok" }], action: null, disconnect: "disconnect", clientIdNeeded: false });

  const failed = plain(m.serverView(notes, { phase: "failed", message: "the sign-in was cancelled at the server" }));
  assert.deepEqual(failed.notes, [{ text: "Sign-in did not finish: the sign-in was cancelled at the server", tone: "error" }]);
  assert.equal(failed.action, "connect", "it can be tried again");

  const idle = plain(m.serverView(notes, { phase: "idle" }));
  assert.deepEqual([idle.badge, idle.notes, idle.action], [{ text: "Needs sign-in", tone: "" }, [{ text: "the server asks for a sign-in", tone: "" }], "connect"]);
  const down = plain(m.serverView({ ...notes, state: "failed", message: "could not reach notes.example.com" }, { phase: "idle" }));
  assert.deepEqual([down.badge, down.notes], [{ text: "Not connected", tone: "error" }, [{ text: "could not reach notes.example.com", tone: "error" }]]);
  const stillAsks = plain(m.serverView(notes, { phase: "signed-in" }));
  assert.deepEqual(stillAsks.notes, [{ text: "Signed in, but the server still says: the server asks for a sign-in", tone: "error" }], "signed in but the server still asks: a problem, said as one");
});

test("Connect sends the saved server's address to the existing sign-in route and sends the browser where it answers", async () => {
  const m = model();
  const asked: unknown[] = [];
  const out = await m.startConnect(notes, "", async (body) => (asked.push(body), { status: 200, body: { authorizationUrl: "https://auth.example.com/authorize?state=x", clientIdSource: "registered" } }));
  assert.deepEqual(plain(out), { go: "https://auth.example.com/authorize?state=x" });
  assert.deepEqual(plain(asked), [{ serverUrl: notes.url }]);
  await m.startConnect(notes, "typed-id", async (body) => (asked.push(body), { status: 200, body: { authorizationUrl: "https://a.example.com/" } }));
  assert.deepEqual(plain(asked[1]), { serverUrl: notes.url, clientId: "typed-id" });
  assert.match(PAGE, /fetch\("\/api\/mcp\/sign-in", \{ method: "POST"/, "the page uses the sign-in route #271 added, not a new one");
});

test("a refused sign-in shows the failed state, not a hang: a 400, a client id the server needs, a dropped request, and no answer at all", async () => {
  const m = model();
  assert.deepEqual(plain(await m.startConnect(notes, "", async () => ({ status: 400, body: { error: "the server names https://evil.example.com/mcp, not https://notes.example.com/mcp, so signing in to it is refused" } }))), {
    failed: "the server names https://evil.example.com/mcp, not https://notes.example.com/mcp, so signing in to it is refused",
    clientIdNeeded: false,
  });
  const needs = plain(await m.startConnect(notes, "", async () => ({ status: 400, body: { error: "this server cannot register clients, so a client id is needed.", code: "client-id-needed" } })));
  assert.deepEqual(needs, { failed: "this server cannot register clients, so a client id is needed.", clientIdNeeded: true });
  assert.equal(m.serverView(notes, { phase: "failed", message: needs.failed!, clientIdNeeded: true }).clientIdNeeded, true, "the row asks for a client id");

  assert.match((await m.startConnect(notes, "", async () => { throw new TypeError("Failed to fetch"); })).failed!, /could not reach Deorbital \(Failed to fetch\)/);
  assert.match((await m.startConnect(notes, "", async () => ({ status: 502, body: {} }))).failed!, /HTTP 502/);

  const started = Date.now();
  const hung = await m.startConnect(notes, "", () => new Promise(() => {}), 50);
  assert.deepEqual(plain(hung), { failed: "the server did not answer in time. Try again.", clientIdNeeded: false });
  assert.ok(Date.now() - started < 2000, "it gave up on its own");
});

test("the result of a sign-in lands on the row of the saved server it was for, or on the section when it names none", () => {
  const m = model();
  const other = { ...notes, id: "s2", name: "files", url: "https://files.example.com/mcp" };
  assert.deepEqual(plain(m.resultRow([notes, other], { ok: true, message: "Signed in to https://files.example.com/mcp.", serverUrl: other.url })), { id: "s2", row: { phase: "signed-in" } });
  assert.deepEqual(plain(m.resultRow([notes, other], { ok: false, message: "the sign-in was cancelled at the server", serverUrl: notes.url })), {
    id: "s1",
    row: { phase: "failed", message: "the sign-in was cancelled at the server" },
  });
  assert.equal(m.resultRow([notes], { ok: false, message: "this sign-in is not one Deorbital started", serverUrl: null }).id, null);
});

test("a connected server that says something, such as a renewal that failed, shows it in the error colours and keeps its tools and Disconnect", () => {
  const view = plain(model().serverView({ ...notes, state: "connected", message: "could not renew the sign-in: the sign-in server answered HTTP 503. Try again later", tools: 2 }, { phase: "idle" }));
  assert.deepEqual(view, { badge: { text: "Connected", tone: "ok" }, tools: 2, notes: [{ text: "could not renew the sign-in: the sign-in server answered HTTP 503. Try again later", tone: "error" }], action: null, disconnect: "disconnect", clientIdNeeded: false });
});

test("Disconnect shows on a connected server only, waits once pressed, and uses #208's route", () => {
  const m = model();
  const live = { ...notes, state: "connected" as const, message: null, tools: 2 };
  assert.equal(m.serverView(live, { phase: "idle" }).disconnect, "disconnect");
  assert.equal(m.serverView(live, { phase: "disconnecting" }).disconnect, "disconnecting");
  assert.equal(m.serverView(notes, { phase: "idle" }).disconnect, null, "nothing to disconnect before a sign-in");
  assert.match(PAGE, /send\("POST", "\/api\/mcp-servers\/" \+ s\.id \+ "\/disconnect"\)/, "the route #293 added, not a new one");
});

test("Settings has an MCP servers section with the list and an Add server form", () => {
  const html = String(loadAssets()["/settings"]!.body);
  assert.match(html, /<a class="nav-row" href="#\/settings\/servers" data-slug="servers">/);
  for (const id of ["srv-list", "srv-status", "srv-form", "srv-name", "srv-url", "srv-add"]) assert.ok(html.includes(`id="${id}"`), `the page has #${id}`);
  assert.match(html, /<button id="srv-add" class="primary" type="submit" disabled>/, "the add form rests quiet until it is touched");
});

// ---- over HTTP, with the sign-in stubbed ----------------------------------------------------------------------------

let tmp: string;
const open: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-mcp-connect-"));
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  rmSync(tmp, { recursive: true, force: true });
});

/** A running app whose sign-in is a stub: `finish` does what the test says, and the MCP runtime connects once a token "exists". */
async function app(finish: (query: { code?: string | null; state?: string | null }) => Promise<{ serverUrl: string }>) {
  const db = openDb(join(tmp, "app.db"));
  const store = createMcpServers(db);
  const signedIn = new Set<string>();
  const connects: string[] = [];
  const running = new Map<string, McpServerStatus>();
  const mcp = {
    async add(_owner: OwnerId, s: { name: string; url: string }): Promise<McpServerStatus> {
      connects.push(s.name);
      const status: McpServerStatus = signedIn.has(s.url)
        ? { ...s, state: "connected", message: null, tools: 2 }
        : { ...s, state: "needs-sign-in", message: "the server asks for a sign-in", tools: 0 };
      running.set(s.name, status);
      return status;
    },
    async remove(_owner: OwnerId, name: string) {
      return running.delete(name);
    },
    status: () => [...running.values()],
  };
  const signIn: Pick<SignIn, "start" | "finish"> = {
    async start(_owner, _session, input) {
      return { authorizationUrl: `https://auth.example.com/authorize?state=stub&resource=${encodeURIComponent(input.serverUrl)}`, clientIdSource: "registered", flow: "web" };
    },
    async finish(_owner, _session, query) {
      const done = await finish(query);
      signedIn.add(done.serverUrl); // what storing the token means to the stub runtime
      return done;
    },
  };
  const mcpServers = createMcpServersApi({ store, mcp, signOut: (_owner, url) => signedIn.delete(url) });
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    mcpServers,
    mcpSignIn: createMcpSignInApi({ signIn, onSignedIn: mcpServers.reconnect }),
    assets: loadAssets(),
    allowedHosts: ["127.0.0.1"],
  } as unknown as WebDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  open.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, redirect: "manual", headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: text ? (JSON.parse(text) as any) : undefined, location: res.headers.get("location") };
  };
  return { call, connects };
}

test("over HTTP: add a server, press Connect, come back, and it is connected with its tools, with no restart; Disconnect undoes it", async () => {
  const w = await app(async (q) => {
    assert.equal(q.code, "the-code");
    return { serverUrl: "https://notes.example.com/mcp" };
  });
  const added = await w.call("POST", "/api/mcp-servers", { name: "notes", url: "https://notes.example.com/mcp" });
  assert.deepEqual([added.status, added.json.state], [201, "needs-sign-in"]);
  const started = await w.call("POST", "/api/mcp/sign-in", { serverUrl: added.json.url });
  assert.match(started.json.authorizationUrl, /^https:\/\/auth\.example\.com\/authorize\?/);
  const back = await w.call("GET", "/api/mcp/sign-in/callback?code=the-code&state=stub");
  assert.deepEqual([back.status, back.location], [303, "/settings?back=1#/settings/servers"]);
  const result = await w.call("GET", "/api/mcp/sign-in/result");
  assert.deepEqual(result.json.result, { ok: true, message: "Signed in to https://notes.example.com/mcp.", serverUrl: "https://notes.example.com/mcp" });
  const list = await w.call("GET", "/api/mcp-servers");
  assert.deepEqual(list.json.map((s: Server_) => [s.name, s.state, s.tools]), [["notes", "connected", 2]], "connected, without a restart");
  assert.deepEqual(w.connects, ["notes", "notes"], "added once, connected again after the sign-in");

  const off = await w.call("POST", `/api/mcp-servers/${added.json.id}/disconnect`);
  assert.deepEqual([off.status, off.json.state, off.json.signedOut], [200, "needs-sign-in", true], "Disconnect deletes the sign-in and the row needs one again");
  assert.deepEqual((await w.call("GET", "/api/mcp-servers")).json.map((s: Server_) => s.state), ["needs-sign-in"]);
});

test("over HTTP: a refused or cancelled sign-in stores nothing, does not reconnect, and Settings says why on the row", async () => {
  const w = await app(async () => {
    const e = new SignInError("the sign-in was cancelled at the server");
    e.serverUrl = "https://notes.example.com/mcp";
    throw e;
  });
  await w.call("POST", "/api/mcp-servers", { name: "notes", url: "https://notes.example.com/mcp" });
  const back = await w.call("GET", "/api/mcp/sign-in/callback?error=access_denied&state=stub");
  assert.deepEqual([back.status, back.location], [303, "/settings?back=1#/settings/servers"]);
  assert.deepEqual((await w.call("GET", "/api/mcp/sign-in/result")).json.result, { ok: false, message: "the sign-in was cancelled at the server", serverUrl: "https://notes.example.com/mcp" });
  assert.equal((await w.call("GET", "/api/mcp/sign-in/result")).json.result, null, "said once, so a reload does not say it again");
  assert.deepEqual((await w.call("GET", "/api/mcp-servers")).json.map((s: Server_) => s.state), ["needs-sign-in"]);
  assert.deepEqual(w.connects, ["notes"], "nothing to connect again");
});

test("over HTTP: a wrong state names no server, so the message goes on the section", async () => {
  const w = await app(async () => {
    throw new SignInError("this sign-in is not one Deorbital started, or it has expired. Start it again.");
  });
  await w.call("GET", "/api/mcp/sign-in/callback?code=c&state=forged");
  assert.deepEqual((await w.call("GET", "/api/mcp/sign-in/result")).json.result, { ok: false, message: "this sign-in is not one Deorbital started, or it has expired. Start it again.", serverUrl: null });
});
