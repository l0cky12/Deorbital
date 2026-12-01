import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { checkTool, getApproval } from "../src/approvals/approvals.ts";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createVault } from "../src/vault/vault.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createSearch } from "../src/search/search.ts";
import { createUsageApi } from "../src/web/usage.ts";
import { createWebServer } from "../src/web/server.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const BOB = "bob" as OwnerId;
const UNKNOWN_BOT = "00000000-0000-4000-8000-000000000000";

let tmp: string;
let stack: ReturnType<typeof build>;
let servers: Server[];
let alice: Bot;
let other: Bot;

function build() {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  return { db, vault, bots };
}

async function serve(owner: OwnerId): Promise<string> {
  const unused = async () => {
    throw new Error("not used by these tests");
  };
  const server = createWebServer({
    owner,
    bots: stack.bots,
    chat: createChat(stack.db, stack.bots, { run: unused }),
    search: createSearch(stack.db),
    settings: createSettingsApi({ ...stack, providers: { listModels: unused, verifyKey: unused } }),
    schedules: createSchedulesApi({ scheduler: createScheduler(stack.db, createQueue(stack.db), stack.bots) }),
    approvals: createApprovalsApi(stack),
    usage: createUsageApi(stack),
    memories: createMemoriesApi({ memories: createMemories(stack.db), bots: stack.bots }),
    aboutMe: createAboutMe(stack.db),
    assets: {},
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function call(base: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

/** A bot asks to use a tool and needs a person, the way the tool layer does. Returns the request id. */
function ask(bot: Bot, tool: string, summary: string, owner: OwnerId = LOCAL_OWNER): number {
  const v = checkTool(stack.db, { ownerId: owner, botId: bot.id, tool, summary });
  assert.equal(v.outcome, "pending");
  return v.outcome === "pending" ? v.approvalId : -1;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-approvals-web-"));
  servers = [];
  stack = build();
  const provider = stack.vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const make = (name: string) =>
    stack.bots.create(LOCAL_OWNER, { name, instructions: "", selection: { providerId: provider.id, model: "m" }, tools: ["web_browse"] });
  alice = make("alice");
  other = make("other");
});
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  stack.db.close();
  rmSync(tmp, { recursive: true, force: true });
});

test("a person lists one bot's pending requests, answers one, and the waiting call sees the answer", async () => {
  const base = await serve(LOCAL_OWNER);
  const mine = ask(alice, "web_browse", "Read https://example.com/page");
  ask(other, "http_request", "POST https://example.com/hook");

  const listed = await call(base, "GET", `/api/bots/${alice.id}/approvals`);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.map((a: { id: number; tool: string; summary: string }) => [a.id, a.tool, a.summary]), [[mine, "web_browse", "Read https://example.com/page"]]);

  assert.equal(getApproval(stack.db, { ownerId: LOCAL_OWNER, id: mine })?.status, "pending");
  const answered = await call(base, "POST", `/api/approvals/${mine}`, { decision: "approved" });
  assert.equal(answered.status, 200);
  assert.equal(answered.json.status, "approved");
  assert.equal(getApproval(stack.db, { ownerId: LOCAL_OWNER, id: mine })?.status, "approved");

  assert.deepEqual((await call(base, "GET", `/api/bots/${alice.id}/approvals`)).json, []);
});

test("a denial is recorded, and a request can be answered only once", async () => {
  const base = await serve(LOCAL_OWNER);
  const id = ask(alice, "web_browse", "Read https://example.com");
  assert.equal((await call(base, "POST", `/api/approvals/${id}`, { decision: "denied" })).json.status, "denied");

  const again = await call(base, "POST", `/api/approvals/${id}`, { decision: "approved" });
  assert.equal(again.status, 409);
  assert.match(again.json.error, /already denied/);
  assert.equal(getApproval(stack.db, { ownerId: LOCAL_OWNER, id })?.status, "denied");
});

test("an expired request cannot be approved late", async () => {
  const base = await serve(LOCAL_OWNER);
  const v = checkTool(stack.db, { ownerId: LOCAL_OWNER, botId: alice.id, tool: "web_browse", summary: "x", ttlMs: 1 });
  assert.equal(v.outcome, "pending");
  await new Promise((r) => setTimeout(r, 15));
  const late = await call(base, "POST", `/api/approvals/${v.outcome === "pending" ? v.approvalId : 0}`, { decision: "approved" });
  assert.equal(late.status, 409);
  assert.match(late.json.error, /expired/);
});

test("bad answers are refused without touching the request", async () => {
  const base = await serve(LOCAL_OWNER);
  const id = ask(alice, "web_browse", "Read https://example.com");
  for (const body of [{ decision: "yes" }, { decision: "timed_out" }, {}, [], "approved"]) {
    assert.equal((await call(base, "POST", `/api/approvals/${id}`, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await call(base, "POST", "/api/approvals/9999", { decision: "approved" })).status, 404);
  assert.equal(getApproval(stack.db, { ownerId: LOCAL_OWNER, id })?.status, "pending");
});

test("one owner can neither see nor answer another owner's requests", async () => {
  const bob = await serve(BOB);
  const id = ask(alice, "web_browse", "Read https://example.com");
  assert.equal((await call(bob, "GET", `/api/bots/${alice.id}/approvals`)).status, 404);
  assert.equal((await call(bob, "POST", `/api/approvals/${id}`, { decision: "approved" })).status, 404);
  assert.equal((await call(bob, "PUT", `/api/bots/${alice.id}/rules/web_browse`, { rule: "allow" })).status, 404);
  assert.equal(getApproval(stack.db, { ownerId: LOCAL_OWNER, id })?.status, "pending");
});

test("rules: every tool starts on its default, a rule can be set, changed and cleared, and the tool layer obeys it", async () => {
  const base = await serve(LOCAL_OWNER);
  const rules = (id: string) => call(base, "GET", `/api/bots/${id}/rules`);
  const verdict = (tool: string) => checkTool(stack.db, { ownerId: LOCAL_OWNER, botId: alice.id, tool, risk: "internet", summary: "s" }).outcome;

  const start = await rules(alice.id);
  assert.deepEqual(start.json, [
    { tool: "web_search", rule: null },
    { tool: "web_browse", rule: null },
    { tool: "http_request", rule: null },
    { tool: "workspace_files", rule: null },
    { tool: "ask_user", rule: null },
    { tool: "memory", rule: null },
    { tool: "delegate", rule: null },
    { tool: "mcp", rule: null },
  ]);
  assert.equal(verdict("web_browse"), "pending"); // the default for an internet tool is to ask

  assert.deepEqual((await call(base, "PUT", `/api/bots/${alice.id}/rules/web_browse`, { rule: "block" })).json, { tool: "web_browse", rule: "block" });
  assert.equal(verdict("web_browse"), "block"); // refused at once: no request is created
  assert.deepEqual((await rules(alice.id)).json.find((r: { tool: string }) => r.tool === "web_browse"), { tool: "web_browse", rule: "block" });
  assert.equal((await rules(other.id)).json.find((r: { tool: string }) => r.tool === "web_browse").rule, null); // per bot

  await call(base, "PUT", `/api/bots/${alice.id}/rules/web_browse`, { rule: "allow" });
  assert.equal(verdict("web_browse"), "allow");

  assert.deepEqual((await call(base, "DELETE", `/api/bots/${alice.id}/rules/web_browse`)).json, { tool: "web_browse", rule: null });
  assert.equal(verdict("web_browse"), "pending");
  assert.equal((await call(base, "DELETE", `/api/bots/${alice.id}/rules/web_browse`)).status, 200); // clearing twice is fine
});

test("rules reject unknown tools, unknown rules and unknown bots", async () => {
  const base = await serve(LOCAL_OWNER);
  assert.equal((await call(base, "PUT", `/api/bots/${alice.id}/rules/rm_rf`, { rule: "allow" })).status, 404);
  assert.equal((await call(base, "DELETE", `/api/bots/${alice.id}/rules/rm_rf`)).status, 404);
  for (const body of [{ rule: "maybe" }, {}, { rule: null }, "allow"]) {
    assert.equal((await call(base, "PUT", `/api/bots/${alice.id}/rules/web_browse`, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await call(base, "GET", `/api/bots/${UNKNOWN_BOT}/rules`)).status, 404);
  assert.equal((await call(base, "PUT", `/api/bots/${UNKNOWN_BOT}/rules/web_browse`, { rule: "allow" })).status, 404);
  assert.equal((await call(base, "GET", `/api/bots/${UNKNOWN_BOT}/approvals`)).status, 404);
  assert.equal((await call(base, "GET", `/api/bots/${alice.id}/rules`)).json.every((r: { rule: unknown }) => r.rule === null), true);
});
