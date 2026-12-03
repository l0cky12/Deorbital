import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity, recordAction, recordApproval, recordOwnerAction } from "../src/activity/log.ts";
import { createBots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { connectHttp } from "../src/mcp/http.ts";
import { startMcp } from "../src/mcp/mcp.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSearch } from "../src/search/search.ts";
import { createTransfer, exportToMarkdown } from "../src/transfer/transfer.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { mcpServerKey } from "../src/vault/mcp-tokens.ts";
import { createVault } from "../src/vault/vault.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { createUsageApi } from "../src/web/usage.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { startHttpFixture } from "./fixtures/mcp-http-server.ts";

const ACCESS = "mcp-access-PLAINTEXT-MARKER-0123456789abcdef";
const REFRESH = "mcp-refresh-PLAINTEXT-MARKER-fedcba9876543210";
const SERVER = "https://mcp.example.com/mcp";
const BOB = "bob" as OwnerId;

let tmp: string;
let dbPath: string;
const servers: Server[] = [];
const remotes: { close(): Promise<void> }[] = [];
const open: { close(): void | Promise<void> }[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-mcp-tokens-"));
  dbPath = join(tmp, "app.db");
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
  await Promise.all(remotes.splice(0).map((r) => r.close()));
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  rmSync(tmp, { recursive: true, force: true });
});

function setup() {
  const db = openDb(dbPath);
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const key = loadMasterKey(join(tmp, "vault.key"));
  const vault = createVault(db, key);
  return { db, key, vault, tokens: vault.mcpTokens };
}

const signIn = { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: new Date("2030-01-01T00:00:00Z") };
const identity = (s: string) => s;

/** Stands in for code that would send a token somewhere. Thrown, not asserted: `assert.throws` would take an assertion error as the refusal it wants. */
class Handed extends Error {}
const handed = (): never => {
  throw new Handed("a token was handed to code that would send it");
};
/** `call` must throw, and must not have reached `handed`. */
function refused(call: () => unknown, message?: RegExp, what = "") {
  assert.throws(call, (e: unknown) => {
    assert.ok(!(e instanceof Handed), `${what} a token was handed over`);
    return message === undefined || message.test((e as Error).message);
  });
}

// ---- store, read, delete ---------------------------------------------------------------------------------

test("a stored token comes back only through the use calls, and its status holds no token", () => {
  const { tokens } = setup();
  const status = tokens.store(LOCAL_OWNER, SERVER, signIn);

  assert.equal(tokens.useAccessToken(LOCAL_OWNER, SERVER, identity), ACCESS);
  assert.equal(tokens.useRefreshToken(LOCAL_OWNER, SERVER, identity), REFRESH);
  assert.deepEqual(Object.keys(status).sort(), ["expiresAt", "hasRefreshToken", "serverUrl", "updatedAt"]);
  assert.equal(status.serverUrl, SERVER);
  assert.equal(status.hasRefreshToken, true);
  assert.equal(status.expiresAt, "2030-01-01T00:00:00.000Z");
  assert.deepEqual(tokens.status(LOCAL_OWNER, SERVER), status);
  for (const text of [JSON.stringify(status), JSON.stringify(tokens), String(tokens.store)]) {
    assert.ok(!text.includes(ACCESS) && !text.includes(REFRESH));
  }
});

test("a sign-in without a refresh token or an expiry says so, and has nothing to refresh with", () => {
  const { tokens } = setup();
  const status = tokens.store(LOCAL_OWNER, SERVER, { accessToken: ACCESS });
  assert.deepEqual([status.hasRefreshToken, status.expiresAt], [false, null]);
  assert.equal(tokens.useAccessToken(LOCAL_OWNER, SERVER, identity), ACCESS);
  refused(() => tokens.useRefreshToken(LOCAL_OWNER, SERVER, handed), /no refresh token stored/);
});

test("storing again replaces the whole sign-in, so an old refresh token is not kept", () => {
  const { tokens, db } = setup();
  tokens.store(LOCAL_OWNER, SERVER, signIn);
  tokens.store(LOCAL_OWNER, SERVER, { accessToken: "second-access" });

  assert.equal(tokens.useAccessToken(LOCAL_OWNER, SERVER, identity), "second-access");
  assert.equal(tokens.status(LOCAL_OWNER, SERVER)?.hasRefreshToken, false);
  assert.equal(tokens.status(LOCAL_OWNER, SERVER)?.expiresAt, null);
  assert.equal((db.prepare("SELECT count(*) AS n FROM mcp_tokens").get() as { n: number }).n, 1);
});

test("removing a sign-in deletes it, says whether there was one, and lets a new one be stored", () => {
  const { tokens, db } = setup();
  tokens.store(LOCAL_OWNER, SERVER, signIn);
  assert.equal(tokens.remove(LOCAL_OWNER, SERVER), true);
  assert.equal(tokens.remove(LOCAL_OWNER, SERVER), false);

  assert.equal(tokens.status(LOCAL_OWNER, SERVER), undefined);
  refused(() => tokens.useAccessToken(LOCAL_OWNER, SERVER, handed), /no access token stored/);
  refused(() => tokens.useRefreshToken(LOCAL_OWNER, SERVER, handed), /no refresh token stored/);
  assert.equal((db.prepare("SELECT count(*) AS n FROM mcp_tokens").get() as { n: number }).n, 0);

  tokens.store(LOCAL_OWNER, SERVER, { accessToken: "again" });
  assert.equal(tokens.useAccessToken(LOCAL_OWNER, SERVER, identity), "again");
});

test("a sign-in that cannot be stored leaves the earlier one alone", () => {
  const { tokens } = setup();
  tokens.store(LOCAL_OWNER, SERVER, signIn);
  assert.throws(() => tokens.store(LOCAL_OWNER, SERVER, { accessToken: "" }), /access token is required/);
  assert.throws(() => tokens.store(LOCAL_OWNER, SERVER, { accessToken: "x", refreshToken: "" }), /refresh token cannot be empty/);
  assert.throws(() => tokens.store(LOCAL_OWNER, SERVER, { accessToken: "x", expiresAt: new Date(NaN) }), /not a valid date/);
  assert.throws(() => tokens.store(LOCAL_OWNER, "ftp://mcp.example.com/mcp", { accessToken: "x" }), /http:\/\/ or https:\/\//);
  assert.throws(() => tokens.store(LOCAL_OWNER, "not a url", { accessToken: "x" }), /complete address/);
  assert.equal(tokens.useAccessToken(LOCAL_OWNER, SERVER, identity), ACCESS);
  assert.equal(tokens.useRefreshToken(LOCAL_OWNER, SERVER, identity), REFRESH);
});

test("one owner cannot see, use, replace or remove another owner's sign-in", () => {
  const { tokens } = setup();
  tokens.store(LOCAL_OWNER, SERVER, signIn);

  assert.equal(tokens.status(BOB, SERVER), undefined);
  refused(() => tokens.useAccessToken(BOB, SERVER, handed), /no access token stored/);
  assert.equal(tokens.remove(BOB, SERVER), false);
  tokens.store(BOB, SERVER, { accessToken: "bobs" });
  assert.equal(tokens.useAccessToken(BOB, SERVER, identity), "bobs");
  assert.equal(tokens.useAccessToken(LOCAL_OWNER, SERVER, identity), ACCESS);
});

// ---- sealed at rest --------------------------------------------------------------------------------------

test("the tokens never appear in the database file, and the master key is needed to read them", () => {
  const { db, tokens } = setup();
  tokens.store(LOCAL_OWNER, SERVER, signIn);
  const row = db.prepare("SELECT access_secret, refresh_secret FROM mcp_tokens").get() as { access_secret: Uint8Array; refresh_secret: Uint8Array };
  for (const [secret, plain] of [[row.access_secret, ACCESS], [row.refresh_secret, REFRESH]] as const) {
    assert.ok(secret.length > plain.length, "sealed: nonce and tag on top of the text");
    assert.ok(!Buffer.from(secret).includes(plain));
  }

  db.close(); // checkpoints the WAL into app.db
  for (const file of [dbPath, `${dbPath}-wal`].filter(existsSync)) {
    const bytes = readFileSync(file);
    assert.ok(!bytes.includes(ACCESS) && !bytes.includes(REFRESH), `${file} contains a plaintext token`);
  }

  const db2 = openDb(dbPath);
  assert.equal(createVault(db2, loadMasterKey(join(tmp, "vault.key"))).mcpTokens.useAccessToken(LOCAL_OWNER, SERVER, identity), ACCESS);
  const other = createVault(db2, loadMasterKey(join(tmp, "other.key"))).mcpTokens;
  refused(() => other.useAccessToken(LOCAL_OWNER, SERVER, handed));
  refused(() => other.useRefreshToken(LOCAL_OWNER, SERVER, handed));
});

test("a sealed token copied onto another server, owner or column will not decrypt", () => {
  const { db, tokens } = setup();
  const other = "https://other.example.com/mcp";
  tokens.store(LOCAL_OWNER, SERVER, signIn);
  tokens.store(LOCAL_OWNER, other, { accessToken: "other-access", refreshToken: "other-refresh" });
  tokens.store(BOB, SERVER, { accessToken: "bobs-access" });
  const column = (col: string, owner: OwnerId, url: string) => (db.prepare(`SELECT ${col} AS v FROM mcp_tokens WHERE owner_id = ? AND server_url = ?`).get(owner, url) as { v: Uint8Array }).v;
  const put = (col: string, value: Uint8Array, owner: OwnerId, url: string) => db.prepare(`UPDATE mcp_tokens SET ${col} = ? WHERE owner_id = ? AND server_url = ?`).run(value, owner, url);

  // The first server's token, copied over the other server's row.
  put("access_secret", column("access_secret", LOCAL_OWNER, SERVER), LOCAL_OWNER, other);
  refused(() => tokens.useAccessToken(LOCAL_OWNER, other, handed));
  // The first owner's token, copied over bob's row for the same server.
  put("access_secret", column("access_secret", LOCAL_OWNER, SERVER), BOB, SERVER);
  refused(() => tokens.useAccessToken(BOB, SERVER, handed));
  // An access token copied into the refresh column.
  put("refresh_secret", column("access_secret", LOCAL_OWNER, SERVER), LOCAL_OWNER, SERVER);
  refused(() => tokens.useRefreshToken(LOCAL_OWNER, SERVER, handed));
});

// ---- only for the URL it was stored for ------------------------------------------------------------------

test("the token is handed over only to a request for the URL it was stored for", () => {
  const { tokens } = setup();
  tokens.store(LOCAL_OWNER, SERVER, signIn);

  for (const elsewhere of [
    "https://mcp.example.org/mcp", // another site
    "https://evil.example.com/mcp", // another host
    "https://mcp.example.com.evil.example/mcp", // a look-alike host
    "https://mcp.example.com:8443/mcp", // another port
    "http://mcp.example.com/mcp", // the same address without TLS
    "https://mcp.example.com/other", // another path
    "https://mcp.example.com/mcp/", // another path
    "https://mcp.example.com/mcp?x=1", // another query
    "https://mcp.example.com/",
  ]) {
    refused(() => tokens.useAccessToken(LOCAL_OWNER, elsewhere, handed), /^no access token stored for that server$/, elsewhere);
    refused(() => tokens.useRefreshToken(LOCAL_OWNER, elsewhere, handed), /^no refresh token stored for that server$/, elsewhere);
    assert.equal(tokens.status(LOCAL_OWNER, elsewhere), undefined, elsewhere);
    assert.equal(tokens.remove(LOCAL_OWNER, elsewhere), false, elsewhere);
  }
  // A username in front of the host is refused outright, since a library would send the request to the host after the @.
  const trick = "https://mcp.example.com@evil.example/mcp";
  refused(() => tokens.useAccessToken(LOCAL_OWNER, trick, handed), /username or password/);
  assert.throws(() => tokens.status(LOCAL_OWNER, trick), /username or password/);
  for (const bad of ["", "mcp.example.com/mcp", "file:///etc/passwd", "javascript:alert(1)"]) {
    refused(() => tokens.useAccessToken(LOCAL_OWNER, bad, handed), /address must/, bad);
  }
  assert.equal(tokens.status(LOCAL_OWNER, SERVER)?.hasRefreshToken, true, "none of those touched the stored sign-in");
});

test("the same address written another way is the same server", () => {
  const { tokens } = setup();
  tokens.store(LOCAL_OWNER, "https://MCP.Example.com:443/mcp#section", signIn);
  assert.equal(mcpServerKey("https://MCP.Example.com:443/mcp#section"), SERVER);
  assert.equal(tokens.useAccessToken(LOCAL_OWNER, SERVER, identity), ACCESS);
  assert.equal(tokens.useAccessToken(LOCAL_OWNER, "https://mcp.example.com/mcp#other", identity), ACCESS);
});

test("a server address cannot carry a username or password into the vault", () => {
  const { tokens } = setup();
  assert.throws(() => tokens.store(LOCAL_OWNER, "https://user:pass@mcp.example.com/mcp", { accessToken: ACCESS }), /username or password/);
  assert.throws(() => tokens.store(LOCAL_OWNER, "https://user@mcp.example.com/mcp", { accessToken: ACCESS }), /username or password/);
});

test("the database refuses rows with no owner, and a table without one would not migrate", () => {
  const { db } = setup();
  const sealed = Buffer.from("x");
  assert.throws(() => db.prepare("INSERT INTO mcp_tokens (owner_id, server_url, access_secret) VALUES ('nobody', ?, ?)").run(SERVER, sealed), /FOREIGN KEY/);
  assert.throws(() => db.prepare("INSERT INTO mcp_tokens (owner_id, server_url, access_secret) VALUES ('local', '', ?)").run(sealed));
  assert.throws(() => db.prepare("INSERT INTO mcp_tokens (owner_id, server_url) VALUES ('local', ?)").run(SERVER), /NOT NULL/);
});

// ---- where a token must never turn up --------------------------------------------------------------------

/** A whole install with one OpenRouter bot, a chat, activity and a sign-in stored for a remote MCP server. */
function install() {
  const { db, key, vault } = setup();
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const providers = createProviders(db, vault);
  const chat = createChat(db, bots, { run: async () => ({ text: "unused" }) });
  const transfer = createTransfer({ db, vault, bots, providers });
  const provider = vault.add(LOCAL_OWNER, { name: "Router", kind: "openrouter", apiKey: "sk-or-v1-not-the-token" });
  const bot = bots.create(LOCAL_OWNER, { name: "Helper", instructions: "Be brief.", selection: { providerId: provider.id, model: "m" }, tools: ["mcp" as never] });
  const conversation = chat.start(LOCAL_OWNER, bot.id);
  db.prepare("INSERT INTO messages (owner_id, conversation_id, role, content) VALUES (?, ?, 'user', 'Hello')").run(LOCAL_OWNER, conversation.id);
  recordAction(db, { ownerId: LOCAL_OWNER, botId: bot.id, action: "mcp_docs_search", detail: { outcome: "ran", url: SERVER } });
  recordApproval(db, { ownerId: LOCAL_OWNER, botId: bot.id, action: "mcp_docs_search", decision: "approved" });
  recordOwnerAction(db, { ownerId: LOCAL_OWNER, action: "settings_changed" });
  vault.mcpTokens.store(LOCAL_OWNER, SERVER, signIn);
  return { db, key, vault, bots, providers, chat, transfer, bot };
}

/** What the token is written as in each place a copy could turn up: the text itself, and the usual encodings of it. */
const forms = (secret: string) => [secret, Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("hex"), JSON.stringify(Array.from(Buffer.from(secret)))];

test("a stored token is in no export file, no activity entry and no other table", () => {
  const a = install();
  const sealed = a.db.prepare("SELECT access_secret, refresh_secret FROM mcp_tokens").get() as { access_secret: Uint8Array; refresh_secret: Uint8Array };
  const needles = [ACCESS, REFRESH, "PLAINTEXT-MARKER", ...forms(ACCESS), ...forms(REFRESH), ...[sealed.access_secret, sealed.refresh_secret].flatMap((s) => [Buffer.from(s).toString("base64"), Buffer.from(s).toString("hex")])];
  const assertClean = (what: string, text: string) => {
    for (const needle of needles) assert.equal(text.includes(needle), false, `${what} leaked ${needle.slice(0, 14)}…`);
  };

  const exported = a.transfer.export(LOCAL_OWNER);
  assertClean("the JSON export", JSON.stringify(exported));
  assertClean("the Markdown export", exportToMarkdown(exported));
  assert.equal(JSON.stringify(exported).includes("mcp.example.com"), false, "the export does not even name the server a sign-in is for");
  assertClean("the activity log", JSON.stringify(listActivity(a.db, { ownerId: LOCAL_OWNER, botId: a.bot.id })));

  // Every other table, row by row: a token turning up anywhere a prompt, an approval or a result is built from would show here.
  const tables = (a.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'mcp_tokens' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
  let rows = 0;
  for (const table of tables) {
    for (const row of a.db.prepare(`SELECT * FROM "${table}"`).all()) {
      rows++;
      assertClean(`table ${table}`, JSON.stringify(row, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") + Buffer.from(v).toString("base64") : v)));
    }
  }
  assert.ok(rows > 5, "the scan had rows to look at");
});

test("a stored token is in no HTTP response from the app", async () => {
  const a = install();
  const unused = (): never => {
    throw new Error("not used");
  };
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(a.db),
    bots: a.bots,
    chat: a.chat,
    settings: createSettingsApi({ vault: a.vault, bots: a.bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } }),
    schedules: createSchedulesApi({ scheduler: createScheduler(a.db, createQueue(a.db), a.bots) }),
    approvals: createApprovalsApi({ db: a.db, bots: a.bots, key: Buffer.alloc(32) }),
    usage: createUsageApi({ db: a.db, bots: a.bots }),
    search: createSearch(a.db),
    memories: createMemoriesApi({ memories: createMemories(a.db), bots: a.bots }),
    aboutMe: createAboutMe(a.db),
    transfer: a.transfer,
    assets: loadAssets(),
    allowedHosts: ["127.0.0.1"],
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const paths = ["/api/export?format=json", "/api/export?format=markdown", "/api/bots", "/api/providers", "/api/schedules", "/api/usage", "/api/search?q=Hello", "/api/tools", "/api/notifications", "/api/about-me", "/api/devices", "/settings", "/"];
  let ok = 0;
  for (const path of paths) {
    const res = await fetch(`${base}${path}`);
    const body = await res.text();
    if (res.status === 200) ok++;
    for (const needle of [ACCESS, REFRESH, "PLAINTEXT-MARKER", ...forms(ACCESS), ...forms(REFRESH)]) assert.equal(body.includes(needle), false, `${path} leaked ${needle.slice(0, 14)}…`);
    assert.equal(body.includes("mcp_tokens"), false, `${path} names the token table`);
    for (const [, value] of res.headers) assert.equal(value.includes("PLAINTEXT-MARKER"), false, `${path} leaked a token in a header`);
  }
  assert.ok(ok >= 8, `most of the pages answered (${ok} of ${paths.length})`);
});

test("a remote MCP server gets no sign-in from a stored token yet, and the model never sees one", async () => {
  const { tokens } = setup();
  const fx = await startHttpFixture();
  remotes.push(fx);
  tokens.store(LOCAL_OWNER, fx.url, signIn);

  const mcp = await startMcp([{ name: "rx", url: fx.url }], { allowPrivateNetworks: true, onError: (s, m) => assert.fail(`${s}: ${m}`) });
  open.push(mcp);
  const echo = mcp.tools.find((t) => t.tool === "echo")!;
  const result = await echo.call({ text: "hi" });
  // What the model is shown: the tool list, and the result.
  const modelView = JSON.stringify([mcp.tools.map(({ call: _, ...tool }) => tool), result]);
  for (const needle of [ACCESS, REFRESH, "PLAINTEXT-MARKER"]) assert.equal(modelView.includes(needle), false);
  assert.match(modelView, /echo: hi/);

  const client = await connectHttp({ name: "rx", url: fx.url }, { allowPrivateNetworks: true });
  await client.call("echo", { text: "x" });
  await client.close();
  assert.ok(fx.seen.length > 0);
  for (const s of fx.seen) {
    assert.equal(s.headers.authorization, undefined);
    assert.equal(JSON.stringify(s.headers).includes("PLAINTEXT-MARKER"), false);
  }
  // The token is still there, for the request that is allowed to carry it.
  assert.equal(tokens.useAccessToken(LOCAL_OWNER, fx.url, identity), ACCESS);
});
