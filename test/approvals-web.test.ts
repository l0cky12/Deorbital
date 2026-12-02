import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import { recordAction } from "../src/activity/log.ts";
import { checkTool, getApproval, listPending, resolveApproval, setRule } from "../src/approvals/approvals.ts";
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
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { createToolbox } from "../src/tools/toolbox.ts";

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
  const unused = (): never => {
    throw new Error("not used by these tests");
  };
  const server = createWebServer({
    owner,
    auth: noSignIn(stack.db, owner),
    bots: stack.bots,
    chat: createChat(stack.db, stack.bots, { run: unused }),
    search: createSearch(stack.db),
    settings: createSettingsApi({ ...stack, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } }),
    schedules: createSchedulesApi({ scheduler: createScheduler(stack.db, createQueue(stack.db), stack.bots) }),
    approvals: createApprovalsApi({ ...stack, key: Buffer.alloc(32) }),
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
  for (const body of [{ decision: "yes" }, { decision: "timed_out" }, { decision: "always" }, {}, [], "approved"]) {
    const res = await call(base, "POST", `/api/approvals/${id}`, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.error, 'decision must be "approved", "denied" or "always_allow"');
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
    { tool: "computer", rule: null },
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

// ---- the activity log --------------------------------------------------------------------------------

type View = { id: number; kind: string; tool: string; asked: string | null; outcome?: string | null; decision?: string; timedOut?: boolean };
const activity = async (base: string, botId: string, query = "") => call(base, "GET", `/api/bots/${botId}/activity${query}`);

/** Runs real tool calls for `bot` through the toolbox: one that runs, one blocked, and one the person denies. */
async function useTools(bot: Bot): Promise<void> {
  const tools = createToolbox(stack.db, { approvalPollMs: 5 }).forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
  await tools.call("workspace_files", { op: "write", path: "plan.txt", content: "the plan" });
  setRule(stack.db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "workspace_files", rule: "block" });
  await tools.call("workspace_files", { op: "list" });
  setRule(stack.db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "workspace_files", rule: "approval" });
  const held = tools.call("workspace_files", { op: "read", path: "plan.txt" });
  let waiting = listPending(stack.db, { ownerId: LOCAL_OWNER });
  while (waiting.length === 0) {
    await new Promise((r) => setTimeout(r, 5));
    waiting = listPending(stack.db, { ownerId: LOCAL_OWNER });
  }
  resolveApproval(stack.db, { ownerId: LOCAL_OWNER, id: waiting[0]!.id, decision: "denied" });
  await held;
}

const filer = () =>
  stack.bots.create(LOCAL_OWNER, { name: "filer", instructions: "", selection: alice.selection, tools: ["workspace_files"] });

test("activity: one bot's tool calls and the person's decisions, newest first, as the person was shown them", async () => {
  const base = await serve(LOCAL_OWNER);
  const bot = filer();
  await useTools(bot);

  const got = await activity(base, bot.id);
  assert.equal(got.status, 200);
  assert.equal(got.json.before, null);
  assert.deepEqual(
    got.json.entries.map((e: View) => [e.kind, e.tool, e.asked, e.kind === "action" ? e.outcome : `${e.decision}${e.timedOut ? " (timed out)" : ""}`]),
    [
      ["action", "workspace_files", "read plan.txt", "denied"],
      ["approval", "workspace_files", "read plan.txt", "denied"],
      ["action", "workspace_files", "list .", "blocked"],
      ["action", "workspace_files", "write 8 bytes to plan.txt", "ran"],
    ],
  );
  assert.ok(got.json.entries.every((e: { at: string }) => !Number.isNaN(Date.parse(e.at))));
  assert.deepEqual((await activity(base, bot.id, "?kind=approval")).json.entries.map((e: View) => e.kind), ["approval"]);
  assert.deepEqual((await activity(base, bot.id, "?kind=action")).json.entries.map((e: View) => e.kind), ["action", "action", "action"]);
});

test("activity: pages with before and limit, and says when there is no more", async () => {
  const base = await serve(LOCAL_OWNER);
  for (let i = 1; i <= 5; i++) recordAction(stack.db, { ownerId: LOCAL_OWNER, botId: alice.id, action: "web_browse", detail: { summary: `read page ${i}`, outcome: "ran" } });

  const first = (await activity(base, alice.id, "?limit=2")).json;
  assert.deepEqual(first.entries.map((e: View) => e.asked), ["read page 5", "read page 4"]);
  assert.equal(first.before, first.entries[1].id);
  const second = (await activity(base, alice.id, `?limit=2&before=${first.before}`)).json;
  assert.deepEqual(second.entries.map((e: View) => e.asked), ["read page 3", "read page 2"]);
  const last = (await activity(base, alice.id, `?limit=2&before=${second.before}`)).json;
  assert.deepEqual(last.entries.map((e: View) => e.asked), ["read page 1"]);
  assert.equal(last.before, null);
  // A full last page does not promise another one.
  assert.equal((await activity(base, alice.id, "?limit=5")).json.before, null);
});

test("activity: an empty bot is an empty page, not an error", async () => {
  const base = await serve(LOCAL_OWNER);
  assert.deepEqual((await activity(base, other.id)).json, { entries: [], before: null });
  assert.deepEqual((await activity(base, other.id, "?kind=approval")).json, { entries: [], before: null });
});

test("activity: only the owner's own records, and nothing for another owner's bot", async () => {
  const mine = await serve(LOCAL_OWNER);
  const bob = await serve(BOB);
  recordAction(stack.db, { ownerId: LOCAL_OWNER, botId: alice.id, action: "web_browse", detail: { summary: "mine", outcome: "ran" } });
  recordAction(stack.db, { ownerId: BOB, botId: alice.id, action: "web_browse", detail: { summary: "bob's, same bot id", outcome: "ran" } });
  recordAction(stack.db, { ownerId: LOCAL_OWNER, botId: other.id, action: "web_browse", detail: { summary: "another bot", outcome: "ran" } });

  assert.deepEqual((await activity(mine, alice.id)).json.entries.map((e: View) => e.asked), ["mine"]);
  assert.equal((await activity(bob, alice.id)).status, 404);
  assert.equal((await activity(mine, UNKNOWN_BOT)).status, 404);
});

test("activity: bad paging and filter values are refused", async () => {
  const base = await serve(LOCAL_OWNER);
  for (const q of ["?limit=0", "?limit=101", "?limit=abc", "?limit=1.5", "?before=0", "?before=-3", "?kind=chat", "?kind="]) {
    assert.equal((await activity(base, alice.id, q)).status, 400, q);
  }
});

// The page's activity rows, run on what the server really sends. `el` builds plain objects instead of DOM nodes.
const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");
type Fake = { tag: string; kids: Fake[]; textContent?: string; className?: string; removed: boolean; click?: () => void };
function pageRows() {
  const start = PAGE.indexOf("// activity rows: start");
  const end = PAGE.indexOf("// activity rows: end");
  assert.ok(start > 0 && end > start, "the page marks its activity rows");
  const el = (tag: string, props: object, ...kids: Fake[]): Fake => {
    const node: Fake & { addEventListener(type: string, f: () => void): void; remove(): void } = {
      tag,
      kids,
      removed: false,
      addEventListener: (_type, f) => (node.click = f),
      remove: () => (node.removed = true),
    };
    return Object.assign(node, props);
  };
  const ctx = { el };
  return runInNewContext(`${PAGE.slice(start, end)}\n({ activityItem, activityEmpty })`, ctx) as {
    activityItem(e: unknown): Fake;
    activityEmpty(kind: string | null, name: string): string;
  };
}
const textOf = (n: Fake): string => (n.removed ? "" : n.textContent ?? n.kids.map(textOf).filter(Boolean).join(" | "));
const find = (n: Fake, cls: string): Fake | undefined => (n.className?.split(" ").includes(cls) ? n : n.kids.map((k) => find(k, cls)).find(Boolean));

test("activity page: each row shows when, which tool, how it ended and what it was asked, as text", async () => {
  const base = await serve(LOCAL_OWNER);
  const bot = filer();
  await useTools(bot);
  recordAction(stack.db, { ownerId: LOCAL_OWNER, botId: bot.id, action: "wake", detail: { conversationId: "c1" } });
  const { activityItem } = pageRows();

  const entries = (await activity(base, bot.id)).json.entries as (View & { at: string })[];
  const year = String(new Date(entries[0]!.at).getFullYear());
  const rows = entries.map((e) => {
    const time = find(activityItem(e), "act-head")!.kids[2]!;
    assert.equal(time.tag, "time");
    assert.ok(time.textContent!.includes(year), "a log can span years, so the time shows the year");
    return textOf(activityItem(e)).replace(time.textContent!, "WHEN");
  });
  assert.deepEqual(rows, [
    "wake | Woken from outside | WHEN | A signed request from outside started a run in a new chat.",
    "workspace_files | Not run: you denied it | WHEN | read plan.txt",
    "workspace_files | You denied | WHEN | read plan.txt",
    "workspace_files | Blocked by your settings | WHEN | list .",
    "workspace_files | Ran | WHEN | write 8 bytes to plan.txt",
  ]);
});

test("activity page: a long request is cut and says so, and markup in it stays text", async () => {
  const base = await serve(LOCAL_OWNER);
  const task = `<img src=x onerror=alert(1)> ${"summarise the report ".repeat(40)}`;
  recordAction(stack.db, { ownerId: LOCAL_OWNER, botId: alice.id, action: "delegate", detail: { summary: `Hand a task to other: ${task}`, outcome: "ran" } });
  const [entry] = (await activity(base, alice.id)).json.entries;
  const row = pageRows().activityItem(entry);

  const asked = find(row, "act-asked")!;
  assert.equal(asked.tag, "p");
  assert.ok(asked.textContent!.startsWith("Hand a task to other: <img src=x onerror=alert(1)>"), "markup must arrive as text");
  assert.equal(asked.textContent!.length, 281);
  assert.ok(asked.textContent!.endsWith("…"));
  const cut = find(row, "act-cut")!;
  assert.equal(cut.textContent, "Shortened here. Show the rest");

  cut.click!();
  assert.equal(asked.textContent, entry.asked);
  assert.equal(cut.removed, true);
});

test("activity page: an empty bot gets a sentence saying what will show up, for either filter", async () => {
  const base = await serve(LOCAL_OWNER);
  const { activityEmpty } = pageRows();
  assert.deepEqual((await activity(base, other.id)).json.entries, []);
  assert.match(activityEmpty(null, "other"), /^Nothing recorded for other yet\. Each time it uses one of Deorbital's tools/);
  assert.match(activityEmpty("approval", "other"), /^No approvals yet\. When other asks before using a tool/);
});

/** The bot's saved rule for one tool, read through the API. Null means none is saved. */
async function ruleFor(base: string, bot: Bot, tool: string): Promise<string | null> {
  return (await call(base, "GET", `/api/bots/${bot.id}/rules`)).json.find((r: { tool: string }) => r.tool === tool).rule;
}

test("always allow approves the request and saves an allow rule the tool layer obeys", async () => {
  const base = await serve(LOCAL_OWNER);
  const id = ask(alice, "web_browse", "Read https://example.com");

  const answered = await call(base, "POST", `/api/approvals/${id}`, { decision: "always_allow" });
  assert.equal(answered.status, 200);
  assert.equal(answered.json.status, "approved");
  assert.equal(getApproval(stack.db, { ownerId: LOCAL_OWNER, id })?.status, "approved");
  assert.equal(await ruleFor(base, alice, "web_browse"), "allow");
  assert.equal(await ruleFor(base, other, "web_browse"), null); // per bot
  assert.deepEqual(checkTool(stack.db, { ownerId: LOCAL_OWNER, botId: alice.id, tool: "web_browse", summary: "again" }), { outcome: "allow" });
});

test("always allow on another owner's request is not found and saves nothing", async () => {
  const base = await serve(LOCAL_OWNER);
  const bob = await serve(BOB);
  const id = ask(alice, "web_browse", "Read https://example.com");
  const res = await call(bob, "POST", `/api/approvals/${id}`, { decision: "always_allow" });
  assert.equal(res.status, 404);
  assert.match(res.json.error, /no such approval request/);
  assert.equal(getApproval(stack.db, { ownerId: LOCAL_OWNER, id })?.status, "pending");
  assert.equal(await ruleFor(base, alice, "web_browse"), null);
});

test("always allow on an expired request is refused and saves nothing", async () => {
  const base = await serve(LOCAL_OWNER);
  const v = checkTool(stack.db, { ownerId: LOCAL_OWNER, botId: alice.id, tool: "web_browse", summary: "x", ttlMs: 1 });
  assert.equal(v.outcome, "pending");
  await new Promise((r) => setTimeout(r, 15));
  const late = await call(base, "POST", `/api/approvals/${v.outcome === "pending" ? v.approvalId : 0}`, { decision: "always_allow" });
  assert.equal(late.status, 409);
  assert.match(late.json.error, /expired/);
  assert.equal(await ruleFor(base, alice, "web_browse"), null);
});

test("always allow never replaces a block set after the card appeared", async () => {
  const base = await serve(LOCAL_OWNER);
  const id = ask(alice, "web_browse", "Read https://example.com");
  await call(base, "PUT", `/api/bots/${alice.id}/rules/web_browse`, { rule: "block" });

  const res = await call(base, "POST", `/api/approvals/${id}`, { decision: "always_allow" });
  assert.equal(res.status, 409);
  assert.match(res.json.error, /blocked in Settings/);
  assert.equal(await ruleFor(base, alice, "web_browse"), "block");
  assert.equal(getApproval(stack.db, { ownerId: LOCAL_OWNER, id })?.status, "pending");
});

test("cards say when always allow is offered, and refuse it where a saved rule would be wrong", async () => {
  const base = await serve(LOCAL_OWNER);
  const plain = ask(alice, "web_browse", "Read https://example.com");
  const mcp = ask(alice, "mcp", "Call a tool on an MCP server");
  const woken = checkTool(stack.db, { ownerId: LOCAL_OWNER, botId: alice.id, tool: "http_request", summary: "POST", requireApproval: true });
  assert.equal(woken.outcome, "pending");
  const everyTool = woken.outcome === "pending" ? woken.approvalId : -1;
  const wokenMcp = checkTool(stack.db, { ownerId: LOCAL_OWNER, botId: alice.id, tool: "mcp", summary: "Call a tool", requireApproval: true });
  const everyToolMcp = wokenMcp.outcome === "pending" ? wokenMcp.approvalId : -1;
  // Written before the column existed: nobody knows which run asked, so the card must not offer a rule.
  const legacy = Number(
    stack.db
      .prepare("INSERT INTO approvals (owner_id, bot_id, tool, summary, created_at, expires_at) VALUES (?, ?, 'web_browse', 'old', ?, ?)")
      .run(LOCAL_OWNER, alice.id, new Date().toISOString(), new Date(Date.now() + 60_000).toISOString()).lastInsertRowid,
  );

  const listed = await call(base, "GET", `/api/bots/${alice.id}/approvals`);
  assert.deepEqual(listed.json.map((a: { id: number; alwaysAllow: string }) => [a.id, a.alwaysAllow]), [
    [plain, "offered"],
    [mcp, "shared_rule"],
    [everyTool, "every_tool_run"],
    [everyToolMcp, "shared_rule"],
    [legacy, "every_tool_run"],
  ]);

  const shared = await call(base, "POST", `/api/approvals/${mcp}`, { decision: "always_allow" });
  assert.equal(shared.status, 409);
  assert.match(shared.json.error, /All MCP tools share one rule/);
  const every = await call(base, "POST", `/api/approvals/${everyTool}`, { decision: "always_allow" });
  assert.equal(every.status, 409);
  assert.match(every.json.error, /asks before every tool/);

  for (const [id, tool] of [[mcp, "mcp"], [everyTool, "http_request"]] as const) {
    assert.equal(getApproval(stack.db, { ownerId: LOCAL_OWNER, id })?.status, "pending");
    assert.equal(await ruleFor(base, alice, tool), null);
  }
});

test("when the rule cannot be saved, the request is not approved either", async () => {
  const base = await serve(LOCAL_OWNER);
  const id = ask(alice, "web_browse", "Read https://example.com");
  stack.db.exec("CREATE TRIGGER fail_rules BEFORE INSERT ON tool_rules BEGIN SELECT RAISE(ABORT, 'disk full'); END;");

  const quiet = console.error;
  console.error = () => {};
  const res = await call(base, "POST", `/api/approvals/${id}`, { decision: "always_allow" }).finally(() => (console.error = quiet));
  assert.equal(res.status, 500);
  assert.equal(res.json.error, "Could not save the rule, so the request was not approved. Nothing changed.");
  assert.equal(getApproval(stack.db, { ownerId: LOCAL_OWNER, id })?.status, "pending");
  assert.equal(await ruleFor(base, alice, "web_browse"), null);
});
