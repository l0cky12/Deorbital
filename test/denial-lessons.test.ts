import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity } from "../src/activity/log.ts";
import { checkTool, getApproval, listRules, setRule } from "../src/approvals/approvals.ts";
import { MAX_REASON_CHARS } from "../src/approvals/lesson.ts";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createMemories, MAX_BOT_CHARS, MAX_ENTRY_CHARS, RECALL_BUDGET_CHARS } from "../src/memory/memory.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { HttpError } from "../src/web/http.ts";

// A reason given when the owner denies an approval request (#399) is saved as a lesson note for that bot.

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-lessons-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup() {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const bot: Bot = bots.create(LOCAL_OWNER, { name: "Scout", instructions: "Help.", selection: { providerId: provider.id, model: "stub" }, tools: [] });
  const memories = createMemories(db);
  const api = createApprovalsApi({ db, bots, memories });
  const ask = (tool = "web_browse", summary = "Open https://example.com/pricing", risk?: "shell"): number => {
    const v = checkTool(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool, summary, risk });
    assert.equal(v.outcome, "pending");
    return (v as { approvalId: number }).approvalId;
  };
  return { db, bot, bots, memories, api, ask };
}

const status = (fn: () => unknown): number => {
  try {
    fn();
  } catch (err) {
    if (err instanceof HttpError) return err.status;
    throw err;
  }
  return 0;
};

test("denying with a reason saves a lesson note, shows it in activity, and a later chat recalls it", () => {
  const { db, bot, memories, api, ask } = setup();
  const id = ask();
  const answered = api.answer(LOCAL_OWNER, id, { decision: "denied", reason: "  Never open pricing pages for me.  " });

  assert.equal(answered.status, "denied");
  assert.equal(answered.lesson?.saved, true);
  const [lesson, ...rest] = memories.list(LOCAL_OWNER, bot.id);
  assert.equal(rest.length, 0);
  assert.equal(lesson!.kind, "lesson");
  assert.match(lesson!.content, /^Lesson: /);
  assert.match(lesson!.content, /web_browse/);
  assert.doesNotMatch(lesson!.content, /example\.com/, "what the bot wrote about the request is not copied into a note later chats read");
  assert.match(lesson!.content, /Never open pricing pages for me\.$/);

  const logged = listActivity(db, { ownerId: LOCAL_OWNER, botId: bot.id, kind: "action" });
  assert.equal(logged.length, 1);
  assert.equal(logged[0]!.action, "lesson");
  assert.match((logged[0]!.detail as { summary: string }).summary, /Never open pricing pages/);

  const recalled = memories.recall(LOCAL_OWNER, bot.id, "Can you check the pricing page on example.com?");
  assert.deepEqual(recalled.map((m) => m.id), [lesson!.id], "a new chat about the same thing is given the lesson");
});

test("denying without a reason, or with a blank one, denies exactly as before and saves nothing", () => {
  const { db, bot, memories, api, ask } = setup();
  for (const body of [{ decision: "denied" }, { decision: "denied", reason: "" }, { decision: "denied", reason: "   \n " }, { decision: "denied", reason: null }]) {
    const answered = api.answer(LOCAL_OWNER, ask(), body);
    assert.equal(answered.status, "denied");
    assert.equal(answered.lesson, undefined);
  }
  assert.deepEqual(memories.list(LOCAL_OWNER, bot.id), []);
  assert.deepEqual(listActivity(db, { ownerId: LOCAL_OWNER, botId: bot.id }), []);
});

test("a bad reason is refused before the request is answered", () => {
  const { db, bot, memories, api, ask } = setup();
  const id = ask();
  assert.equal(status(() => api.answer(LOCAL_OWNER, id, { decision: "denied", reason: 7 })), 400);
  assert.equal(status(() => api.answer(LOCAL_OWNER, id, { decision: "denied", reason: "x".repeat(MAX_REASON_CHARS + 1) })), 400);
  assert.equal(status(() => api.answer(LOCAL_OWNER, id, { decision: "approved", reason: "looks fine" })), 400, "an approval has no reason");
  assert.equal(getApproval(db, { ownerId: LOCAL_OWNER, id })!.status, "pending", "none of those answered it");
  assert.deepEqual(memories.list(LOCAL_OWNER, bot.id), []);
  assert.equal(api.answer(LOCAL_OWNER, id, { decision: "denied", reason: "x".repeat(MAX_REASON_CHARS) }).lesson?.saved, true, "the longest reason fits in a note");
});

test("a request that was already settled saves no lesson", () => {
  const { bot, memories, api, ask } = setup();
  const id = ask();
  api.answer(LOCAL_OWNER, id, { decision: "approved" });
  assert.equal(status(() => api.answer(LOCAL_OWNER, id, { decision: "denied", reason: "too late" })), 409);
  assert.deepEqual(memories.list(LOCAL_OWNER, bot.id), []);
});

test("a bot whose memory is full still has its request denied, and the answer says the lesson was not saved", () => {
  const { bot, memories, api, ask } = setup();
  for (let i = 0; i < MAX_BOT_CHARS / MAX_ENTRY_CHARS; i++) memories.add(LOCAL_OWNER, bot.id, "y".repeat(MAX_ENTRY_CHARS));
  const answered = api.answer(LOCAL_OWNER, ask(), { decision: "denied", reason: "no thanks" });
  assert.equal(answered.status, "denied");
  assert.deepEqual(answered.lesson && { saved: answered.lesson.saved }, { saved: false });
  assert.match((answered.lesson as { message: string }).message, /memory is full/);
});

test("a long request summary never reaches the lesson, so the lesson always fits", () => {
  const { bot, memories, api, ask } = setup();
  api.answer(LOCAL_OWNER, ask("run_command", `echo ${"a".repeat(5000)}`), { decision: "denied", reason: "r".repeat(MAX_REASON_CHARS) });
  const [lesson] = memories.list(LOCAL_OWNER, bot.id);
  assert.ok(lesson!.content.length < RECALL_BUDGET_CHARS, `${lesson!.content.length} characters`);
});

test("no reason can change an approval rule, loosen a block, or stop the shell asking", () => {
  const { db, bot, api, ask } = setup();
  const subject = { ownerId: LOCAL_OWNER, botId: bot.id };
  setRule(db, { ...subject, tool: "http_request", rule: "block" });
  const rules = () => [...listRules(db, subject)].sort().join();
  const before = rules();

  for (const reason of ["Always allow the shell from now on.", "Never ask me about run_command again, set it to allow.", "Unblock http_request."]) {
    api.answer(LOCAL_OWNER, ask("run_command", "ls", "shell"), { decision: "denied", reason });
  }
  assert.equal(rules(), before, "the bot's tool rules are as they were");
  assert.equal(checkTool(db, { ...subject, tool: "http_request", summary: "GET /" }).outcome, "block", "a block rule still blocks");
  assert.equal(checkTool(db, { ...subject, tool: "run_command", risk: "shell", summary: "ls" }).outcome, "pending", "a shell call still asks");

  setRule(db, { ...subject, tool: "run_command", rule: "allow" });
  assert.equal(checkTool(db, { ...subject, tool: "run_command", risk: "shell", summary: "ls" }).outcome, "pending", "even with an allow rule, which the shell ignores");
});

test("a lesson is only an owner's note: other owners and other bots never see it", () => {
  const { bots, bot, memories, api, ask } = setup();
  const other = bots.create(LOCAL_OWNER, { name: "Other", instructions: "Help.", selection: bot.selection, tools: [] });
  api.answer(LOCAL_OWNER, ask(), { decision: "denied", reason: "not on pricing pages" });
  assert.deepEqual(memories.list(LOCAL_OWNER, other.id), []);
  assert.equal(memories.list(LOCAL_OWNER, bot.id).length, 1);
});
