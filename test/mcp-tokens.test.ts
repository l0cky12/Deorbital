import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createMcpTokens } from "../src/vault/mcp-tokens.ts";

const ACCESS = "ACCESS-TOKEN-PLAINTEXT-MARKER-0123456789";
const REFRESH = "REFRESH-TOKEN-PLAINTEXT-MARKER-abcdef9876";
const URL_A = "https://mcp.example.com/mcp";
const BOB = "bob" as OwnerId;

let tmp: string;
let dbPath: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-mcp-tokens-"));
  dbPath = join(tmp, "app.db");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup() {
  const db = openDb(dbPath);
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const key = loadMasterKey(join(tmp, "vault.key"));
  return { db, key, tokens: createMcpTokens(db, key) };
}

test("a stored token is read back only through useToken, and is not in the database file", () => {
  const { db, tokens } = setup();
  tokens.store(LOCAL_OWNER, URL_A, { accessToken: ACCESS, refreshToken: REFRESH });

  assert.equal(tokens.useToken(LOCAL_OWNER, URL_A, (t) => t), ACCESS);
  assert.equal(tokens.useRefreshToken(LOCAL_OWNER, URL_A, (t) => t), REFRESH);
  assert.equal(tokens.has(LOCAL_OWNER, URL_A), true);
  assert.deepEqual(Object.keys(tokens).sort(), ["expiresAt", "has", "remove", "replace", "store", "useRefreshToken", "useToken"], "no call returns a token");

  const raw = db.prepare("SELECT access_token, refresh_token FROM mcp_tokens").get() as { access_token: Uint8Array; refresh_token: Uint8Array };
  for (const [value, plain] of [[raw.access_token, ACCESS], [raw.refresh_token, REFRESH]] as const) {
    assert.ok(!Buffer.from(value).includes(plain), "the column holds ciphertext");
  }
  db.close(); // checkpoints the WAL into app.db
  for (const file of [dbPath, `${dbPath}-wal`].filter(existsSync)) {
    const bytes = readFileSync(file);
    assert.ok(!bytes.includes(ACCESS) && !bytes.includes(REFRESH), `${file} contains a plaintext token`);
  }
});

test("a token is found only for its own owner and its own URL", () => {
  const { tokens } = setup();
  tokens.store(LOCAL_OWNER, URL_A, { accessToken: ACCESS });

  assert.throws(() => tokens.useToken(BOB, URL_A, (t) => t), /no sign-in token/);
  assert.throws(() => tokens.useToken(LOCAL_OWNER, "https://mcp.example.com/other", (t) => t), /no sign-in token/);
  assert.throws(() => tokens.useToken(LOCAL_OWNER, "https://mcp.example.org/mcp", (t) => t), /no sign-in token/);
  assert.throws(() => tokens.useToken(LOCAL_OWNER, "http://mcp.example.com/mcp", (t) => t), /no sign-in token/);
  assert.equal(tokens.has(BOB, URL_A), false);
  assert.equal(tokens.remove(BOB, URL_A), false);
  assert.equal(tokens.has(LOCAL_OWNER, URL_A), true, "another owner's remove changed nothing");
});

test("a sealed value cannot be moved to another URL or owner, or opened with another key", () => {
  const { db, tokens } = setup();
  tokens.store(LOCAL_OWNER, URL_A, { accessToken: ACCESS });
  tokens.store(LOCAL_OWNER, "https://other.example.com/mcp", { accessToken: "SECOND" });

  // Copy the first row's sealed value over the second row, as an attacker with write access to the file could.
  db.exec(`UPDATE mcp_tokens SET access_token = (SELECT access_token FROM mcp_tokens WHERE server_url = '${URL_A}') WHERE server_url = 'https://other.example.com/mcp'`);
  assert.throws(() => tokens.useToken(LOCAL_OWNER, "https://other.example.com/mcp", (t) => t));

  db.exec("UPDATE mcp_tokens SET owner_id = 'bob' WHERE server_url = 'https://mcp.example.com/mcp'");
  assert.throws(() => tokens.useToken(BOB, URL_A, (t) => t));

  const otherKey = createMcpTokens(db, loadMasterKey(join(tmp, "other.key")));
  tokens.store(LOCAL_OWNER, "https://third.example.com/mcp", { accessToken: "THIRD" });
  assert.throws(() => otherKey.useToken(LOCAL_OWNER, "https://third.example.com/mcp", (t) => t));
});

test("store replaces the old tokens, remove deletes the row, and a missing refresh token is an error", () => {
  const { db, tokens } = setup();
  tokens.store(LOCAL_OWNER, URL_A, { accessToken: "old", refreshToken: "old-refresh" });
  tokens.store(LOCAL_OWNER, URL_A, { accessToken: ACCESS });

  assert.equal(tokens.useToken(LOCAL_OWNER, URL_A, (t) => t), ACCESS);
  assert.throws(() => tokens.useRefreshToken(LOCAL_OWNER, URL_A, (t) => t), /no refresh token/);
  assert.equal((db.prepare("SELECT count(*) AS n FROM mcp_tokens").get() as { n: number }).n, 1);

  assert.equal(tokens.remove(LOCAL_OWNER, URL_A), true);
  assert.equal(tokens.remove(LOCAL_OWNER, URL_A), false);
  assert.throws(() => tokens.useToken(LOCAL_OWNER, URL_A, (t) => t), /no sign-in token/);
  assert.equal((db.prepare("SELECT count(*) AS n FROM mcp_tokens").get() as { n: number }).n, 0);
});

test("equivalent spellings of one URL share a row, and a bad URL or empty token stores nothing", () => {
  const { db, tokens } = setup();
  tokens.store(LOCAL_OWNER, "HTTPS://MCP.Example.com:443/mcp#frag", { accessToken: ACCESS });
  assert.equal(tokens.useToken(LOCAL_OWNER, URL_A, (t) => t), ACCESS);

  assert.throws(() => tokens.store(LOCAL_OWNER, "not a url", { accessToken: ACCESS }), /not a valid URL/);
  assert.throws(() => tokens.store(LOCAL_OWNER, "ftp://mcp.example.com/mcp", { accessToken: ACCESS }), /http/);
  assert.throws(() => tokens.store(LOCAL_OWNER, "https://user:pw@mcp.example.com/mcp", { accessToken: ACCESS }), /username or password/);
  assert.throws(() => tokens.store(LOCAL_OWNER, "https://x.example.com/mcp", { accessToken: "" }), /access token is required/);
  assert.equal((db.prepare("SELECT count(*) AS n FROM mcp_tokens").get() as { n: number }).n, 1);
});
