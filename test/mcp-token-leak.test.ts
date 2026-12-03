import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity, recordAction } from "../src/activity/log.ts";
import { listPending, resolveApproval } from "../src/approvals/approvals.ts";
import { createBots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { startMcp } from "../src/mcp/mcp.ts";
import { createTokenRequests } from "../src/mcp/token-request.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { createTransfer, exportToMarkdown } from "../src/transfer/transfer.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createMcpTokens } from "../src/vault/mcp-tokens.ts";
import { createVault } from "../src/vault/vault.ts";
import { startHttpFixture } from "./fixtures/mcp-http-server.ts";

// A stored MCP sign-in token must reach one place only: the Authorization header of a request for its own server URL.
// This runs a bot through a remote MCP tool call with a token stored, then looks for the token in every place the issue
// names, and in every other table of the database. A second run puts the token in on purpose, to show each check can
// find it.

const TOKEN = "FIXTURE-MCP-ACCESS-TOKEN-7f3a9c1e5b2d";
const REFRESH = "FIXTURE-MCP-REFRESH-TOKEN-0e8d6b4a2c19";

let tmp: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-mcp-leak-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

type Wire = { messages: { role: string; content?: string | null; tool_calls?: { function: { arguments: string } }[] }[] };

/** A fake model: its first answer calls the remote `echo` tool with `echoText`, and its second repeats what the tool said. */
async function fakeModel(echoText: string): Promise<{ base: string; prompts: Wire[] }> {
  const prompts: Wire[] = [];
  const stub: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const wire = JSON.parse(body) as Wire;
      prompts.push(wire);
      const result = wire.messages.findLast((m) => m.role === "tool");
      const message = result
        ? { role: "assistant", content: `The server said: ${(JSON.parse(result.content!) as { result: { content: string } }).result.content}` }
        : { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "mcp_rx_echo", arguments: JSON.stringify({ text: echoText }) } }] };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
    });
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (stub.closeAllConnections(), stub.close(r))));
  return { base: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, prompts };
}

type Places = Record<"exportFile" | "activity" | "approvals" | "prompts" | "toolArguments" | "toolResults" | "otherTables", string>;

/** Rows of every table but `mcp_tokens`, with BLOB columns read as bytes so ciphertext is searched too. */
function everythingElse(db: ReturnType<typeof openDb>): string {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'mcp_tokens'").all() as { name: string }[]).map((t) => t.name);
  return names
    .map((name) => (db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]).map((row) => Object.values(row).map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : String(v))).join("\u0000")).join("\n"))
    .join("\n");
}

/** One bot run against a remote MCP server, with the token stored. `plant` also puts the token where it must not be. */
async function run(echoText: string, plant = false) {
  const remote = await startHttpFixture();
  closers.push(() => remote.close());
  const model = await fakeModel(echoText);

  const db = openDb(join(tmp, "app.db"));
  const key = loadMasterKey(join(tmp, "vault.key"));
  const vault = createVault(db, key);
  const tokens = createMcpTokens(db, key);
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const bot = bots.create(LOCAL_OWNER, { name: "Scout", instructions: "Be brief.", selection: { providerId: provider.id, model: "stub" }, tools: ["mcp"] });
  const providers = createProviders(db, vault, { openRouter: { baseUrl: model.base } });

  tokens.store(LOCAL_OWNER, remote.url, { accessToken: TOKEN, refreshToken: REFRESH });
  const mcp = await startMcp([{ name: "rx", url: remote.url }], { allowPrivateNetworks: true, onError: (s, m) => assert.fail(`${s}: ${m}`) });
  closers.push(() => mcp.close());
  const chat = createChat(db, bots, providers, createToolbox(db, { mcp, approvalPollMs: 5 }));

  // The one allowed use: a request for the token's own URL.
  await createTokenRequests(tokens).send(LOCAL_OWNER, new URL(remote.url), { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" }, body: Buffer.from("{}"), allowPrivate: true, maxBytes: 1024, timeoutMs: 2000 });

  const conv = chat.start(LOCAL_OWNER, bot.id);
  const reply = chat.send(LOCAL_OWNER, conv.id, plant ? `My key is ${TOKEN}` : "Use the echo tool.");
  let waiting = listPending(db, { ownerId: LOCAL_OWNER });
  while (waiting.length === 0) {
    await new Promise((r) => setTimeout(r, 5));
    waiting = listPending(db, { ownerId: LOCAL_OWNER });
  }
  assert.equal(resolveApproval(db, { ownerId: LOCAL_OWNER, id: waiting[0]!.id, decision: "approved" }), true);
  await reply;
  if (plant) recordAction(db, { ownerId: LOCAL_OWNER, botId: bot.id, action: "mcp", detail: { note: TOKEN } });

  const transfer = createTransfer({ db, vault, bots, providers });
  const exported = transfer.export(LOCAL_OWNER);
  const second = model.prompts.at(-1)!;
  const places: Places = {
    exportFile: JSON.stringify(exported) + exportToMarkdown(exported),
    activity: JSON.stringify(listActivity(db, { ownerId: LOCAL_OWNER, botId: bot.id })),
    approvals: JSON.stringify(db.prepare("SELECT * FROM approvals").all()),
    prompts: JSON.stringify(model.prompts),
    toolArguments: JSON.stringify(second.messages.flatMap((m) => m.tool_calls ?? []).map((c) => c.function.arguments)),
    toolResults: JSON.stringify(second.messages.filter((m) => m.role === "tool").map((m) => m.content)),
    otherTables: everythingElse(db),
  };
  const stored = db.prepare("SELECT access_token, refresh_token FROM mcp_tokens").get() as { access_token: Uint8Array; refresh_token: Uint8Array };
  return { places, remote, stored, tokens, db };
}

test("a stored token is in no export file, activity entry, prompt, approval, tool argument or tool result, and no other table", async () => {
  const { places, remote, stored } = await run("hello");

  for (const [place, text] of Object.entries(places)) {
    assert.ok(text.length > 2, `${place} was empty, so it proves nothing`);
    assert.ok(!text.includes(TOKEN) && !text.includes(REFRESH), `a token is in ${place}`);
  }
  assert.match(places.toolResults, /echo: hello/, "the run really called the remote tool");
  assert.match(places.approvals, /run echo with/, "the run really went through an approval");

  // The sealed columns are ciphertext, not the token.
  for (const [bytes, plain] of [[stored.access_token, TOKEN], [stored.refresh_token, REFRESH]] as const) {
    assert.ok(!Buffer.from(bytes).includes(plain));
  }

  // The only request that carried the token is the one for its own URL.
  const withToken = remote.seen.filter((s) => JSON.stringify(s.headers).includes(TOKEN));
  assert.equal(withToken.length, 1);
  assert.equal(withToken[0]!.headers.authorization, `Bearer ${TOKEN}`);
});

test("each check finds the token when it is put there on purpose", async () => {
  const { places } = await run(TOKEN, true);

  for (const [place, text] of Object.entries(places)) {
    assert.ok(text.includes(TOKEN), `the check for ${place} would not have seen a leak`);
  }
});
