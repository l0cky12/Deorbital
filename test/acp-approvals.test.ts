import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity } from "../src/activity/log.ts";
import { ACP_RULE, getApproval, listPending, resolveApproval, setRule, type Approval, type RunSource } from "../src/approvals/approvals.ts";
import { createBots } from "../src/bots/bots.ts";
import { ChatError, createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

// A chat with a bot on the stand-in ACP agent (test/fixtures/fake-acp-agent.mjs). "edit-file:<path>" makes the agent ask
// before it writes that file, and its reply says what it was told: "edited", or "refused with <option>".

const AGENT = join(import.meta.dirname, "fixtures", "fake-acp-agent.mjs");
const owner = LOCAL_OWNER;

let tmp: string;
let close: () => void;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-acp-approvals-"));
});
afterEach(() => {
  close();
  rmSync(tmp, { recursive: true, force: true });
});

function setup() {
  const db = openDb(join(tmp, "app.db"));
  close = () => db.close();
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(owner, { name: "Fake agent", kind: "acp", acp: { command: process.execPath, args: [AGENT], keyEnv: null } });
  const bot = bots.create(owner, { name: "Editor", instructions: "Edit what you are asked to.", selection: { providerId: provider.id, model: "fast-1" }, tools: [] });
  const toolbox = createToolbox(db, { approvalPollMs: 5 });
  const chat = createChat(db, bots, createProviders(db, vault), toolbox);
  const conversation = chat.start(owner, bot.id);
  const file = join(bot.workspacePath, "notes.txt");
  const send = (opts: { source?: RunSource; signal?: AbortSignal; prompt?: string } = {}) => chat.send(owner, conversation.id, opts.prompt ?? `edit-file:${file}`, opts);
  async function card(): Promise<Approval> {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 5))) {
      const [first] = listPending(db, { ownerId: owner });
      if (first) return first;
    }
    throw new Error("no approval card appeared");
  }
  const answer = async (decision: "approved" | "denied"): Promise<Approval> => {
    const shown = await card();
    assert.equal(resolveApproval(db, { ownerId: owner, id: shown.id, decision }), true);
    return shown;
  };
  const activity = () => listActivity(db, { ownerId: owner, botId: bot.id, limit: 10 }).map((e) => (e.kind === "approval" ? `${e.action} ${e.decision}` : `${e.action} ${(e.detail as { outcome: string }).outcome}`));
  return { db, bot, toolbox, file, send, card, answer, activity };
}

test("a chat shows a card for the agent's edit, under the acp rule with what the tool asked, and Approve lets it edit the file", async () => {
  const s = setup();
  const [shown, reply] = await Promise.all([s.answer("approved"), s.send()]);
  assert.equal(shown.tool, ACP_RULE);
  assert.equal(shown.summary, `The tool asks to: Edit ${s.file}\nKind: edit\nFiles: ${s.file}`);
  assert.equal(reply.assistant.content, "edited");
  assert.equal(existsSync(s.file), true);
  assert.deepEqual(s.activity(), ["acp approved"]);
});

test("Deny leaves the file unwritten, and the agent still answers", async () => {
  const s = setup();
  const [, reply] = await Promise.all([s.answer("denied"), s.send()]);
  assert.equal(reply.assistant.content, "refused with no");
  assert.equal(existsSync(s.file), false);
  assert.deepEqual(s.activity(), ["acp denied", "acp denied"]);
});

test("a saved allow rule for acp still shows the card, and a block rule refuses with no card", async () => {
  const s = setup();
  setRule(s.db, { ownerId: owner, botId: s.bot.id, tool: ACP_RULE, rule: "allow" });
  const [shown] = await Promise.all([s.answer("denied"), s.send()]);
  assert.equal(shown.tool, ACP_RULE);

  setRule(s.db, { ownerId: owner, botId: s.bot.id, tool: ACP_RULE, rule: "block" });
  const reply = await s.send();
  assert.equal(reply.assistant.content, "refused with no");
  assert.equal(existsSync(s.file), false);
  assert.equal(s.activity()[0], "acp blocked");
});

test("a block rule set while the card waits still refuses after Approve", async () => {
  const s = setup();
  const approveAfterBlock = (async () => {
    const shown = await s.card();
    setRule(s.db, { ownerId: owner, botId: s.bot.id, tool: ACP_RULE, rule: "block" });
    resolveApproval(s.db, { ownerId: owner, id: shown.id, decision: "approved" });
  })();
  const [, reply] = await Promise.all([approveAfterBlock, s.send()]);
  assert.equal(reply.assistant.content, "refused with no");
  assert.equal(existsSync(s.file), false);
  assert.deepEqual(s.activity().slice(0, 2), ["acp blocked", "acp approved"]);
});

test("a card nobody answers in time is a refusal", async () => {
  const s = setup();
  const expire = (async () => {
    const shown = await s.card();
    s.db.prepare("UPDATE approvals SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), shown.id);
  })();
  const [, reply] = await Promise.all([expire, s.send()]);
  assert.equal(reply.assistant.content, "refused with no");
  assert.equal(existsSync(s.file), false);
  assert.equal(s.activity()[0], "acp timed_out");
});

test("stopping the reply while the card waits closes the card as denied, so a late Approve does nothing", async () => {
  const s = setup();
  const stop = new AbortController();
  const sent = s.send({ signal: stop.signal });
  const shown = await s.card();
  stop.abort();
  await assert.rejects(sent, (err: unknown) => err instanceof ChatError && err.code === "stopped");
  assert.equal(getApproval(s.db, { ownerId: owner, id: shown.id })!.status, "denied");
  assert.equal(resolveApproval(s.db, { ownerId: owner, id: shown.id, decision: "approved" }), false);
  assert.equal(existsSync(s.file), false);
});

test("a card still waiting when the agent finishes without the answer is closed as denied", async () => {
  const s = setup();
  const reply = await s.send({ prompt: "ask-permission please" });
  assert.match(reply.assistant.content, /you said: [^]*ask-permission please/);
  const [asked] = s.db.prepare("SELECT id FROM approvals").all() as { id: number }[];
  assert.ok(asked, "a card was shown while the agent waited");
  for (const deadline = Date.now() + 2_000; getApproval(s.db, { ownerId: owner, id: asked.id })!.status === "pending" && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 5));
  assert.equal(getApproval(s.db, { ownerId: owner, id: asked.id })!.status, "denied");
  assert.equal(resolveApproval(s.db, { ownerId: owner, id: asked.id, decision: "approved" }), false, "a late Approve does nothing");
});

test("a request the tool offers no one-time allow for gets no card", async () => {
  const s = setup();
  const reply = await s.send({ prompt: "only-always" });
  assert.equal(reply.assistant.content, "cancelled");
  assert.equal((s.db.prepare("SELECT count(*) AS n FROM approvals").get() as { n: number }).n, 0);
});

test("only a chat run gets an approve function: a scheduled run of the same bot is refused with no card", async () => {
  const s = setup();
  for (const source of ["schedule", "wake", "watch", "trigger", "handoff"] as const) assert.equal(s.toolbox.approverFor(owner, s.bot, source), undefined, source);
  const reply = await s.send({ source: "schedule" });
  assert.equal(reply.assistant.content, "refused with no");
  assert.equal(listPending(s.db, { ownerId: owner }).length, 0);
  assert.deepEqual(s.activity(), []);
});
