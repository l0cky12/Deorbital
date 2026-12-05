import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { askQuestion, getQuestion, listPendingQuestions } from "../src/approvals/questions.ts";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { buildPrompt, createChat } from "../src/chat/chat.ts";
import { extractDraft, SETUP_OPTIONS, SETUP_PROMPT } from "../src/chat/setup.ts";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import type { Providers } from "../src/providers/providers.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { HttpError } from "../src/web/http.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createSettingsApi } from "../src/web/settings.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-setup-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const DRAFT = "You help the owner send the weekly report.\nCheck the numbers against the sheet before you send.";
const SAY_BACK = `So the goal is the weekly report, sent on time. Here is how I would do it:\n\`\`\`instructions\n${DRAFT}\n\`\`\`\nIs that right?`;

function setup() {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const input = (over = {}) => ({ name: "Reporter", instructions: "", selection: { providerId: claude.id, model: "sonnet" }, tools: [] as const, ...over });
  const prompts: string[] = [];
  let reply = "Tell me the goal first.";
  const providers: Pick<Providers, "run"> = {
    async run(_owner, _selection, req) {
      prompts.push(req.prompt);
      return { text: reply };
    },
  };
  const chat = createChat(db, bots, providers);
  const approvals = createApprovalsApi({ db, bots });
  const settings = createSettingsApi({ vault, bots, providers: {} as never });
  const interview = (name = "Reporter") => {
    const bot = bots.create(LOCAL_OWNER, input({ name, setup: true }));
    return { bot, conv: chat.start(LOCAL_OWNER, bot.id) };
  };
  return { db, bots, chat, approvals, settings, input, prompts, interview, say: (text: string) => (reply = text) };
}

const pending = (db: DatabaseSync) => listPendingQuestions(db, { ownerId: LOCAL_OWNER });
const instructionsOf = (bots: ReturnType<typeof setup>["bots"], bot: Bot) => bots.get(LOCAL_OWNER, bot.id)!;

test("a new bot asked to set up starts pending, and a bot created any other way never does", () => {
  const { bots, input } = setup();
  assert.equal(bots.create(LOCAL_OWNER, input({ setup: true })).setupState, "pending");
  assert.equal(bots.create(LOCAL_OWNER, input({ name: "Plain" })).setupState, "done");
  assert.equal(bots.create(LOCAL_OWNER, input({ name: "Written", setup: true, instructions: "Do the work." })).setupState, "done", "a bot that already has instructions has nothing to interview");
});

test("bots that exist before the migration are done, so none of them sees the interview", () => {
  const dir = mkdtempSync(join(tmp, "migrations-"));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  rmSync(join(dir, "0034_bot_setup.sql"));
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, dir);
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  for (const instructions of ["", "Old bot."]) {
    db.prepare("INSERT INTO bots (id, owner_id, name, instructions, provider_id, model, workspace_path) VALUES (?, ?, ?, ?, ?, 'sonnet', ?)").run(`old-${instructions.length}`, LOCAL_OWNER, `old ${instructions.length}`, instructions, provider.id, `/w/${instructions.length}`);
  }
  migrate(db);
  assert.deepEqual(db.prepare("SELECT setup_state FROM bots ORDER BY id").all().map((r) => r.setup_state), ["done", "done"]);
});

test("the interview rules are in the prompt only while the bot has no instructions and its setup is pending", async () => {
  const { chat, bots, prompts, interview, input } = setup();
  const { conv } = interview();
  await chat.send(LOCAL_OWNER, conv.id, "I want the weekly report sent.");
  assert.ok(prompts[0]!.startsWith(SETUP_PROMPT), "the interview leads a bot that has no instructions");
  assert.ok(prompts[0]!.endsWith("I want the weekly report sent."));

  const plain = bots.create(LOCAL_OWNER, input({ name: "Plain" }));
  await chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, plain.id).id, "hi");
  assert.equal(prompts[1], "hi", "an existing bot with empty instructions is not interviewed");

  assert.equal(buildPrompt("Be brief.", [], "hi"), "Be brief.\n\nhi");
  assert.equal(buildPrompt("", [], "hi", "", true), `${SETUP_PROMPT}\n\nhi`);
});

test("the draft in a reply becomes a confirmation, and nothing is written to the instructions yet", async () => {
  const { db, bots, chat, interview, say } = setup();
  const { bot, conv } = interview();
  say("Tell me how you do it today.");
  await chat.send(LOCAL_OWNER, conv.id, "The weekly report, on time.");
  assert.equal(pending(db).length, 0, "a question for more detail asks for no confirmation");

  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, conv.id, "I copy numbers from the sheet and mail them.");
  const [asked] = pending(db);
  assert.equal(asked!.draft, DRAFT);
  assert.deepEqual(asked!.options, [SETUP_OPTIONS.save, SETUP_OPTIONS.edit, SETUP_OPTIONS.more]);
  assert.equal(asked!.botId, bot.id);
  assert.equal(instructionsOf(bots, bot).instructions, "", "an unconfirmed draft is never saved");
  assert.equal(instructionsOf(bots, bot).setupState, "pending");
});

test("Save writes the server's copy of the draft and ends the interview", async () => {
  const { db, bots, chat, approvals, interview, say, prompts } = setup();
  const { bot, conv } = interview();
  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, conv.id, "go");
  const [asked] = pending(db);

  assert.deepEqual(approvals.answerQuestion(LOCAL_OWNER, asked!.id, { answer: SETUP_OPTIONS.save }), { id: asked!.id, answer: "Save" });
  assert.deepEqual([instructionsOf(bots, bot).instructions, instructionsOf(bots, bot).setupState], [DRAFT, "done"]);
  assert.equal(getQuestion(db, { ownerId: LOCAL_OWNER, id: asked!.id })!.status, "answered");

  say("ok");
  await chat.send(LOCAL_OWNER, conv.id, "now do it");
  assert.ok(prompts.at(-1)!.startsWith(DRAFT), "the saved instructions lead the next prompt");
  assert.ok(!prompts.at(-1)!.includes(SETUP_PROMPT));
  assert.throws(() => approvals.answerQuestion(LOCAL_OWNER, asked!.id, { answer: "Save" }), (e) => e instanceof HttpError && e.status === 409, "an answer cannot save twice");
});

test("Edit and Keep talking write nothing and leave the interview going", async () => {
  const { db, bots, chat, approvals, interview, say } = setup();
  const { bot, conv } = interview();
  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, conv.id, "go");
  approvals.answerQuestion(LOCAL_OWNER, pending(db)[0]!.id, { answer: SETUP_OPTIONS.edit });
  assert.deepEqual([instructionsOf(bots, bot).instructions, instructionsOf(bots, bot).setupState], ["", "pending"]);

  await chat.send(LOCAL_OWNER, conv.id, "again");
  approvals.answerQuestion(LOCAL_OWNER, pending(db)[0]!.id, { answer: SETUP_OPTIONS.more });
  assert.deepEqual([instructionsOf(bots, bot).instructions, instructionsOf(bots, bot).setupState], ["", "pending"]);
});

test("a new message withdraws the unanswered draft, and only the newest draft can be saved", async () => {
  const { db, chat, interview, say } = setup();
  const { conv } = interview();
  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, conv.id, "first");
  const [old] = pending(db);
  say(SAY_BACK.replace("weekly report", "monthly report"));
  await chat.send(LOCAL_OWNER, conv.id, "actually monthly");

  assert.equal(getQuestion(db, { ownerId: LOCAL_OWNER, id: old!.id })!.status, "cancelled");
  assert.equal(pending(db).length, 1);
  assert.ok(pending(db)[0]!.draft!.includes("weekly"), "the draft text itself is the one the model wrote last");
});

test("a draft that arrives after the owner skipped setup makes no confirmation", async () => {
  const { db, chat, settings, interview, say } = setup();
  const { bot, conv } = interview();
  say(SAY_BACK);
  const turn = chat.send(LOCAL_OWNER, conv.id, "go");
  await settings.updateBot(LOCAL_OWNER, bot.id, { setupState: "skipped" });
  await turn;
  assert.equal(pending(db).length, 0);
});

test("a reply from a bot that already has instructions makes no confirmation, whatever it writes", async () => {
  const { db, bots, chat, input, say } = setup();
  const done = bots.create(LOCAL_OWNER, input({ name: "Done", instructions: "Be brief." }));
  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, done.id).id, "hi");
  assert.equal(pending(db).length, 0);
});

test("typing instructions by hand withdraws the waiting draft, so Save can no longer overwrite them", async () => {
  const { db, bots, chat, approvals, settings, interview, say } = setup();
  const { bot, conv } = interview();
  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, conv.id, "go");
  const [asked] = pending(db);

  await settings.updateBot(LOCAL_OWNER, bot.id, { instructions: "Written by hand." });
  assert.equal(settings.getBot(LOCAL_OWNER, bot.id).setupState, "skipped");
  assert.equal(pending(db).length, 0);
  assert.throws(() => approvals.answerQuestion(LOCAL_OWNER, asked!.id, { answer: "Save" }), (e) => e instanceof HttpError && e.status === 409);
  assert.equal(instructionsOf(bots, bot).instructions, "Written by hand.", "what the owner typed is not overwritten");
});

test("a Save the server cannot apply is refused whole: the answer is rolled back and the question stays open", async () => {
  const { db, bots, chat, approvals, interview, say } = setup();
  const { bot, conv } = interview();
  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, conv.id, "go");
  const [asked] = pending(db);

  db.prepare("UPDATE bots SET instructions = 'Written elsewhere.' WHERE id = ?").run(bot.id); // a write that never went through the bots module
  assert.throws(() => approvals.answerQuestion(LOCAL_OWNER, asked!.id, { answer: "Save" }), (e) => e instanceof HttpError && e.status === 409);
  assert.equal(instructionsOf(bots, bot).instructions, "Written elsewhere.");
  assert.equal(getQuestion(db, { ownerId: LOCAL_OWNER, id: asked!.id })!.status, "pending");
});

test("Skip ends the interview and writes nothing; typing instructions by hand does the same", async () => {
  const { bots, settings, chat, prompts, interview, say } = setup();
  const { bot, conv } = interview();
  await settings.updateBot(LOCAL_OWNER, bot.id, { setupState: "skipped" });
  assert.deepEqual([instructionsOf(bots, bot).instructions, instructionsOf(bots, bot).setupState], ["", "skipped"]);
  say("hello");
  await chat.send(LOCAL_OWNER, conv.id, "hi");
  assert.equal(prompts[0], "hi", "no interview after a skip");

  const other = bots.create(LOCAL_OWNER, { name: "Typed", instructions: "", selection: bot.selection, tools: [], setup: true });
  await settings.updateBot(LOCAL_OWNER, other.id, { name: "Typed too" });
  assert.equal(instructionsOf(bots, other).setupState, "pending", "an unrelated edit does not end it");
  await settings.updateBot(LOCAL_OWNER, other.id, { instructions: "By hand." });
  assert.equal(instructionsOf(bots, other).setupState, "skipped");
});

test("the settings API takes setup on create and only skipped on update, and shows the state", async () => {
  const { settings, interview } = setup();
  const { bot } = interview();
  assert.equal(settings.getBot(LOCAL_OWNER, bot.id).setupState, "pending");
  await assert.rejects(settings.updateBot(LOCAL_OWNER, bot.id, { setupState: "done" }), (e) => e instanceof HttpError && e.status === 400);
  await assert.rejects(settings.updateBot(LOCAL_OWNER, bot.id, { setupState: "pending" }), (e) => e instanceof HttpError && e.status === 400);
  assert.equal(settings.getBot(LOCAL_OWNER, bot.id).setupState, "pending");
  const made = await settings.createBot(LOCAL_OWNER, { name: "Fresh", instructions: "", providerId: bot.selection.providerId, model: "sonnet", setup: true });
  assert.equal(made.setupState, "pending");
  await assert.rejects(settings.createBot(LOCAL_OWNER, { name: "Bad", providerId: bot.selection.providerId, model: "sonnet", setup: "yes" }), (e) => e instanceof HttpError && e.status === 400);
});

test("extractDraft takes the last instructions block and ignores empty, unclosed and oversized ones", () => {
  assert.equal(extractDraft("a\n```instructions\nOne\n```\nb\n```instructions\nTwo\nlines\n```"), "Two\nlines");
  assert.equal(extractDraft("```Instructions  \r\nOne\r\n```"), "One");
  assert.equal(extractDraft("```instructions\n\n```"), undefined);
  assert.equal(extractDraft("```instructions\nnever closed"), undefined);
  assert.equal(extractDraft("```js\nconsole.log(1)\n```"), undefined);
  assert.equal(extractDraft("```instructions\n" + "x".repeat(20_001) + "\n```"), undefined);
});

test("the chat shows the plan without its instructions block once the card holds it, and the bot still sees the block", async () => {
  const { db, chat, interview, say, prompts } = setup();
  const { conv } = interview();
  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, conv.id, "go");

  const shown = chat.messages(LOCAL_OWNER, conv.id).at(-1)!.content;
  assert.equal(shown, "So the goal is the weekly report, sent on time. Here is how I would do it:\n\nIs that right?");
  assert.ok(!shown.includes("```"));
  assert.equal(pending(db)[0]!.draft, DRAFT);

  await chat.send(LOCAL_OWNER, conv.id, "also cc my manager");
  assert.ok(prompts.at(-1)!.includes(`\`\`\`instructions\n${DRAFT}\n\`\`\``), "the prompt history keeps the draft, so a correction can build on it");
});

test("an instructions block in an ordinary bot's reply is shown as written", async () => {
  const { chat, bots, input, say } = setup();
  const plain = bots.create(LOCAL_OWNER, input({ name: "Plain", instructions: "Help." }));
  const conv = chat.start(LOCAL_OWNER, plain.id);
  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, conv.id, "write me instructions");
  assert.equal(chat.messages(LOCAL_OWNER, conv.id).at(-1)!.content, SAY_BACK);
});

test("Save withdraws the bot's other waiting drafts, and a Save for a bot that is gone is a 404 that keeps the question open", async () => {
  const { db, bots, chat, approvals, interview, say } = setup();
  const { bot, conv } = interview();
  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, conv.id, "go");
  const [first] = pending(db);
  const second = askQuestion(db, { ownerId: LOCAL_OWNER, botId: bot.id, question: "Save this as my instructions?", options: ["Save", "Edit", "Keep talking"], draft: "Another tab's draft." });

  approvals.answerQuestion(LOCAL_OWNER, first!.id, { answer: "Save" });
  assert.equal(getQuestion(db, { ownerId: LOCAL_OWNER, id: second })!.status, "cancelled");

  const gone = interview("Ghost");
  say(SAY_BACK);
  await chat.send(LOCAL_OWNER, gone.conv.id, "go");
  const [orphan] = pending(db);
  bots.remove(LOCAL_OWNER, gone.bot.id);
  assert.throws(() => approvals.answerQuestion(LOCAL_OWNER, orphan!.id, { answer: "Save" }), (e) => e instanceof HttpError && e.status === 404);
  assert.equal(getQuestion(db, { ownerId: LOCAL_OWNER, id: orphan!.id })!.status, "pending");
});
