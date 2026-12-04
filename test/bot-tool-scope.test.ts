import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity } from "../src/activity/log.ts";
import { listPending } from "../src/approvals/approvals.ts";
import { createChat } from "../src/chat/chat.ts";
import { BotChanged, createBots, InvalidBot, type Bot } from "../src/bots/bots.ts";
import { TOOLS, toolsInScope, type ToolName } from "../src/bots/tools.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import type { McpTool } from "../src/mcp/mcp.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createSettingsApi } from "../src/web/settings.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-tool-scope-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const DB = () => join(tmp, "app.db");
const mcpTool: McpTool = { name: "mcp_rx_echo", server: "rx", tool: "echo", description: "", inputSchema: { type: "object" }, call: async () => ({ isError: false, text: "echoed" }) };

function setup() {
  const db = openDb(DB());
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.list(LOCAL_OWNER)[0] ?? vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-or-v1-test" }); // a reopened file keeps its provider
  const make = (toolScope?: ToolName[] | null, tools: ToolName[] = []) =>
    bots.create(LOCAL_OWNER, { name: "Scout", instructions: "Be brief.", selection: { providerId: provider.id, model: "stub" }, tools, ...(toolScope === undefined ? {} : { toolScope }) });
  const toolbox = createToolbox(db, { mcp: { tools: [mcpTool] }, approvalPollMs: 5 });
  const offered = (bot: Bot) => toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })?.definitions.map((d) => d.name) ?? [];
  return { db, vault, bots, make, toolbox, offered };
}

const EVERY = ["web_search", "web_browse", "http_request", "workspace_files", "ask_user", "mcp_rx_echo"];
const parse = (s: string) => JSON.parse(s) as { ok: boolean; reason?: string; message?: string };

test("a bot with no scope is offered every tool, whatever its old stored tool list holds", () => {
  const s = setup();
  assert.equal(s.make().toolScope, null);
  assert.deepEqual(s.offered(s.bots.list(LOCAL_OWNER)[0]!), EVERY);
});

test("a scope filters the set: a tool it leaves out is not offered, and one it names is", () => {
  const s = setup();
  const bot = s.make(["workspace_files", "mcp"]);
  assert.deepEqual(s.offered(bot), ["workspace_files", "mcp_rx_echo"]);
  const noMcp = s.bots.update(LOCAL_OWNER, bot.id, { toolScope: ["web_search", "ask_user"] })!;
  assert.deepEqual(s.offered(noMcp), ["web_search", "ask_user"]);
});

test("an empty scope offers no tools at all", () => {
  const s = setup();
  const bot = s.make([]);
  assert.deepEqual(bot.toolScope, []);
  assert.equal(s.toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" }), undefined);
});

test("a call to a tool that was not offered is refused with a clear error and does not run or log as run", async () => {
  const s = setup();
  const bot = s.make(["ask_user"]);
  const set = s.toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;

  const write = parse(await set.call("workspace_files", { op: "write", path: "n.txt", content: "x" }));
  assert.deepEqual([write.ok, write.reason], [false, "not_allowed"]);
  assert.match(write.message!, /not allowed you to use workspace_files/);
  assert.equal(existsSync(join(bot.workspacePath, "n.txt")), false, "the write did not happen");

  const viaMcp = parse(await set.call("mcp_rx_echo", {}));
  assert.deepEqual([viaMcp.ok, viaMcp.reason], [false, "not_allowed"]);
  assert.equal(parse(await set.call("no_such_tool", {})).reason, "unknown_tool", "a name that never existed keeps its own error");
  assert.deepEqual(listActivity(s.db, { ownerId: LOCAL_OWNER, botId: bot.id }), [], "nothing reached the log");
  assert.deepEqual(listPending(s.db, { ownerId: LOCAL_OWNER }), [], "and no approval card was raised");
});

test("a scope names tools of the toolbox only, in the order of TOOLS, and an unknown name is refused", () => {
  const s = setup();
  assert.deepEqual(s.make(["ask_user", "web_search", "ask_user"]).toolScope, ["web_search", "ask_user"]);
  assert.throws(() => s.bots.update(LOCAL_OWNER, s.bots.list(LOCAL_OWNER)[0]!.id, { toolScope: ["web_search", "rm_rf" as ToolName] }), InvalidBot);
  assert.deepEqual(toolsInScope(null), TOOLS);
});

test("a scope is kept across a reload, an unrelated update keeps it, and an undefined scope never widens it", () => {
  const first = setup();
  const bot = first.make(["web_search"]);
  first.bots.update(LOCAL_OWNER, bot.id, { description: "a note" });
  first.bots.update(LOCAL_OWNER, bot.id, { toolScope: undefined });
  first.db.close();

  const again = setup();
  const reloaded = again.bots.list(LOCAL_OWNER)[0]!;
  assert.deepEqual(reloaded.toolScope, ["web_search"]);
  assert.deepEqual(again.offered(reloaded), ["web_search"]);
  assert.deepEqual(again.bots.update(LOCAL_OWNER, bot.id, { toolScope: null })!.toolScope, null, "null puts every tool back");
});

test("a stored list that cannot be read gives the bot no tools, never more than it had", () => {
  const s = setup();
  const bot = s.make(["web_search"]);
  s.db.prepare("UPDATE bots SET tool_scope = ? WHERE id = ?").run("{not json", bot.id);
  assert.deepEqual(s.bots.get(LOCAL_OWNER, bot.id)!.toolScope, []);
  s.db.prepare("UPDATE bots SET tool_scope = ? WHERE id = ?").run('["web_search","gone_tool"]', bot.id);
  assert.deepEqual(s.bots.get(LOCAL_OWNER, bot.id)!.toolScope, ["web_search"]);
});

test("the settings API saves a scope from the panel's PATCH and returns it, and a bot made without one has none", async () => {
  const s = setup();
  const api = createSettingsApi({ vault: s.vault, bots: s.bots, providers: {} as never });
  const bot = s.make();
  assert.equal(api.getBot(LOCAL_OWNER, bot.id).toolScope, null);

  const saved = await api.updateBot(LOCAL_OWNER, bot.id, { toolScope: ["workspace_files", "ask_user"] });
  assert.deepEqual(saved.toolScope, ["workspace_files", "ask_user"]);
  assert.deepEqual(api.getBot(LOCAL_OWNER, bot.id).toolScope, ["workspace_files", "ask_user"]);
  assert.deepEqual(s.offered(s.bots.get(LOCAL_OWNER, bot.id)!), ["workspace_files", "ask_user"], "the next turn is built from what was saved");

  assert.deepEqual((await api.updateBot(LOCAL_OWNER, bot.id, { description: "x" })).toolScope, ["workspace_files", "ask_user"]);
  await assert.rejects(api.updateBot(LOCAL_OWNER, bot.id, { toolScope: "all" }), /list of names/);
  assert.equal((await api.updateBot(LOCAL_OWNER, bot.id, { toolScope: null })).toolScope, null);
});

test("a save made from a stale scope is refused, and the scope another save made stays", async () => {
  const s = setup();
  const api = createSettingsApi({ vault: s.vault, bots: s.bots, providers: {} as never });
  const bot = s.make();
  const noHttp = TOOLS.filter((t) => t !== "http_request");
  await api.updateBot(LOCAL_OWNER, bot.id, { toolScope: noHttp, expectToolScope: null }); // tab one
  const noMcp = TOOLS.filter((t) => t !== "mcp");
  await assert.rejects(api.updateBot(LOCAL_OWNER, bot.id, { toolScope: noMcp, expectToolScope: null }), (e) => (e as { status?: number }).status === 409); // tab two, opened before tab one saved
  assert.deepEqual(s.bots.get(LOCAL_OWNER, bot.id)!.toolScope, noHttp);
  assert.throws(() => s.bots.update(LOCAL_OWNER, bot.id, { toolScope: [], expectToolScope: [] }), BotChanged);
  assert.deepEqual((await api.updateBot(LOCAL_OWNER, bot.id, { toolScope: [...TOOLS], expectToolScope: noHttp })).toolScope, [...TOOLS], "a save from the current scope goes through");
});

test("a bot with a scope never falls back to a Claude or Codex run, which ignore the toolbox", async () => {
  const s = setup();
  const seen: (boolean | undefined)[] = [];
  const run = async (_o: unknown, _s: unknown, _r: unknown, at: { openRouterOnly?: boolean }) => (seen.push(at.openRouterOnly), { text: "ok", usage: undefined });
  const chat = createChat(s.db, s.bots, { run } as never);
  const bot = s.make();
  for (const scope of [null, ["ask_user"] as ToolName[], [] as ToolName[]]) {
    s.bots.update(LOCAL_OWNER, bot.id, { toolScope: scope });
    await chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, bot.id).id, "hi");
  }
  assert.deepEqual(seen, [false, true, true]);
});

test("run_command is in the scope like any other tool: offered with no scope, left out and refused without it, and never run", async () => {
  const s = setup();
  const toolbox = createToolbox(s.db, { shell: { bwrap: "/nonexistent/bwrap", workspacesRoot: join(tmp, "workspaces") }, approvalPollMs: 5 });
  const names = (bot: Bot) => toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })?.definitions.map((d) => d.name) ?? [];
  const bot = s.make();
  assert.ok(names(bot).includes("run_command"), "a bot with no scope is offered it where the sandbox works");

  const without = s.bots.update(LOCAL_OWNER, bot.id, { toolScope: TOOLS.filter((t) => t !== "run_command") })!;
  assert.ok(!names(without).includes("run_command"));
  const set = toolbox.forBot(LOCAL_OWNER, without, undefined, { source: "chat" })!;
  const refused = parse(await set.call("run_command", { command: "touch escaped" }));
  assert.deepEqual([refused.ok, refused.reason], [false, "not_allowed"]);
  assert.deepEqual(listPending(s.db, { ownerId: LOCAL_OWNER }), [], "no approval card for a command that was never allowed");
  assert.deepEqual(listActivity(s.db, { ownerId: LOCAL_OWNER, botId: bot.id }), []);

  const only = s.bots.update(LOCAL_OWNER, bot.id, { toolScope: ["run_command"] })!;
  assert.deepEqual(names(only), ["run_command"]);
});
