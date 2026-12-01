import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { safeName } from "../src/chat/attachments.ts";
import { ChatError, createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import type { Providers } from "../src/providers/providers.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-attach-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup(limits = {}) {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const bot = bots.create(LOCAL_OWNER, {
    name: "Helper",
    instructions: "You are a helpful bot.",
    selection: { providerId: provider.id, model: "sonnet" },
    tools: [],
  });
  const prompts: string[] = [];
  const providers: Pick<Providers, "run"> = {
    async run(_o, _s, req) {
      prompts.push(req.prompt);
      return { text: "ok" };
    },
  };
  const chat = createChat(db, bots, providers, undefined, limits);
  return { chat, bot, prompts, conv: chat.start(LOCAL_OWNER, bot.id) };
}

const file = (name: string, text = "a,b\n1,2\n") => ({ name, data: Buffer.from(text) });
const invalid = (e: unknown) => e instanceof ChatError && e.code === "invalid";

test("an attached file is saved in the bot's workspace, listed on the message, and named in the prompt", async () => {
  const { chat, bot, prompts, conv } = setup();
  const { user } = await chat.send(LOCAL_OWNER, conv.id, "sum column b", { attachments: [file("data.csv", "a,b\n1,2\n")] });

  assert.equal(user.content, "sum column b", "the message text is stored as typed");
  assert.equal(user.attachments.length, 1);
  const [a] = user.attachments;
  assert.equal(a!.name, "data.csv");
  assert.equal(a!.size, 8);
  assert.match(a!.path, /^attachments\/[0-9a-f]{8}\/data\.csv$/);
  assert.equal(readFileSync(join(bot.workspacePath, a!.path), "utf8"), "a,b\n1,2\n");
  assert.equal(statSync(join(bot.workspacePath, a!.path)).mode & 0o111, 0, "saved without any execute bit");
  assert.ok(prompts[0]!.includes(a!.path), "the bot is told where the file is");
  assert.ok(prompts[0]!.endsWith("]"));

  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id)[0]!.attachments, [a], "the transcript lists it after a reload");
  await chat.send(LOCAL_OWNER, conv.id, "and again?");
  assert.ok(prompts[1]!.includes(a!.path), "later turns still name the file");
});

test("files with the same name, and names that try to be paths, stay inside their own folder", async () => {
  const { chat, bot, conv } = setup();
  const { user } = await chat.send(LOCAL_OWNER, conv.id, "hi", {
    attachments: [file("notes.txt", "one"), file("notes.txt", "two"), file("../../escape.txt", "three"), file("..\\win.txt", "four")],
  });
  assert.deepEqual(user.attachments.map((a) => a.name), ["notes.txt", "notes-2.txt", "escape.txt", "win.txt"]);
  for (const a of user.attachments) assert.ok(existsSync(join(bot.workspacePath, a.path)));
  assert.equal(readFileSync(join(bot.workspacePath, user.attachments[1]!.path), "utf8"), "two");
  assert.equal(safeName(".hidden"), "hidden");
  assert.equal(safeName("a b/../c.txt"), "c.txt");
  assert.equal(safeName(""), "file");
});

test("a file that is too big, the wrong type, empty, or one too many is refused before anything is stored or run", async () => {
  const { chat, bot, prompts, conv } = setup({ maxFiles: 2, maxBytes: 10 });
  const send = (attachments: ReturnType<typeof file>[]) => chat.send(LOCAL_OWNER, conv.id, "hi", { attachments });

  await assert.rejects(send([file("big.txt", "x".repeat(11))]), invalid);
  await assert.rejects(send([file("run.sh", "echo hi")]), invalid);
  await assert.rejects(send([file("tool.exe", "MZ")]), invalid);
  await assert.rejects(send([file("noext", "hi")]), invalid);
  await assert.rejects(send([file("empty.txt", "")]), invalid);
  await assert.rejects(send([file("a.txt", "x"), file("b.txt", "x"), file("c.txt", "x")]), invalid);
  await assert.rejects(send([file("ok.txt", "x"), file("big.txt", "x".repeat(11))]), invalid, "one bad file refuses the lot");

  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id), []);
  assert.equal(prompts.length, 0);
  assert.ok(!existsSync(join(bot.workspacePath, "attachments")), "nothing was written");
});

test("the allowed types are configurable", async () => {
  const { chat, conv } = setup({ extensions: [".sh"] });
  const { user } = await chat.send(LOCAL_OWNER, conv.id, "look at this", { attachments: [file("run.sh", "echo hi")] });
  assert.equal(user.attachments[0]!.name, "run.sh");
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "x", { attachments: [file("a.txt")] }), invalid);
});

test("an attachments folder that is a link out of the workspace is refused", async () => {
  const { chat, bot, prompts, conv } = setup();
  const outside = join(tmp, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(bot.workspacePath, "attachments"));
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "hi", { attachments: [file("a.txt")] }));
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id), []);
  assert.equal(prompts.length, 0);
  assert.ok(!existsSync(join(outside, "a.txt")));
});

test("a message without attachments is unchanged", async () => {
  const { chat, prompts, conv } = setup();
  const { user } = await chat.send(LOCAL_OWNER, conv.id, "hello");
  assert.deepEqual(user.attachments, []);
  assert.equal(prompts[0], "You are a helpful bot.\n\nhello");
});
