import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { safeName } from "../src/chat/attachments.ts";
import { ChatError, createChat, type ConversationId } from "../src/chat/chat.ts";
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

/** What a browser upload does, without HTTP: stage the bytes, then send the message with the saved path. */
const stage = async (chat: ReturnType<typeof setup>["chat"], id: ConversationId, name: string, text = "a,b\n1,2\n") =>
  (await chat.stage(LOCAL_OWNER, id, name, Readable.from([Buffer.from(text)]))).path;
const invalid = (e: unknown) => e instanceof ChatError && e.code === "invalid";
const tooLarge = (e: unknown) => e instanceof ChatError && e.code === "too_large";
const attachmentsOnDisk = (workspace: string) => (existsSync(join(workspace, "attachments")) ? readdirSync(join(workspace, "attachments")) : []);

test("an attached file is saved in the bot's workspace, listed on the message, and named in the prompt", async () => {
  const { chat, bot, prompts, conv } = setup();
  const path = await stage(chat, conv.id, "data.csv", "a,b\n1,2\n");
  const { user } = await chat.send(LOCAL_OWNER, conv.id, "sum column b", { attachments: [path] });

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
  const paths = [
    await stage(chat, conv.id, "notes.txt", "one"),
    await stage(chat, conv.id, "notes.txt", "two"),
    await stage(chat, conv.id, "../../escape.txt", "three"),
    await stage(chat, conv.id, "..\\win.txt", "four"),
  ];
  const { user } = await chat.send(LOCAL_OWNER, conv.id, "hi", { attachments: paths });
  assert.deepEqual(user.attachments.map((a) => a.name), ["notes.txt", "notes.txt", "escape.txt", "win.txt"]);
  assert.equal(new Set(user.attachments.map((a) => a.path)).size, 4, "each file has its own path");
  for (const a of user.attachments) assert.ok(existsSync(join(bot.workspacePath, a.path)));
  assert.equal(readFileSync(join(bot.workspacePath, user.attachments[1]!.path), "utf8"), "two");
  assert.equal(safeName(".hidden"), "hidden");
  assert.equal(safeName("a b/../c.txt"), "c.txt");
  assert.equal(safeName(""), "file");
});

test("any type is accepted, still saved without the execute bit, and never run", async () => {
  const { chat, bot, prompts, conv } = setup();
  const names = ["run.sh", "tool.exe", "noext", "clip.mp4", "a.tar.gz"];
  const paths = [];
  for (const name of names.slice(0, 4)) paths.push(await stage(chat, conv.id, name, "#!/bin/sh\necho hi\n"));
  const { user } = await chat.send(LOCAL_OWNER, conv.id, "look at these", { attachments: paths });
  assert.deepEqual(user.attachments.map((a) => a.name), names.slice(0, 4));
  for (const a of user.attachments) assert.equal(statSync(join(bot.workspacePath, a.path)).mode & 0o111, 0, a.name);
  assert.equal(prompts.length, 1, "only the bot ran, once");
});

test("a file over the limit, an empty one and one too many are refused, and nothing is left behind", async () => {
  const { chat, bot, prompts, conv } = setup({ maxFiles: 2, maxBytes: 10 });

  assert.equal(await stage(chat, conv.id, "edge.txt", "x".repeat(10)).then(() => "saved"), "saved", "a file at the limit is saved");
  await assert.rejects(stage(chat, conv.id, "big.txt", "x".repeat(11)), tooLarge);
  await assert.rejects(stage(chat, conv.id, "empty.txt", ""), invalid);
  await stage(chat, conv.id, "b.txt", "x");
  await assert.rejects(stage(chat, conv.id, "c.txt", "x"), invalid, "two are waiting already");
  assert.equal(attachmentsOnDisk(bot.workspacePath).length, 2, "only the two kept files have a folder");
  assert.equal(prompts.length, 0);
  assert.deepEqual(chat.messages(LOCAL_OWNER, conv.id), []);
});

test("files uploaded at the same time are all kept, and can be listed and sent", async () => {
  const { chat, conv } = setup();
  const paths = await Promise.all(["a.txt", "b.txt", "c.txt"].map((name) => stage(chat, conv.id, name)));
  assert.deepEqual(chat.staged(LOCAL_OWNER, conv.id).map((a) => a.path).sort(), [...paths].sort());
  const { user } = await chat.send(LOCAL_OWNER, conv.id, "hi", { attachments: paths });
  assert.equal(user.attachments.length, 3);
  assert.deepEqual(chat.staged(LOCAL_OWNER, conv.id), []);
});

test("two uploads at once cannot both take the last place", async () => {
  const { chat, conv } = setup({ maxFiles: 1 });
  const results = await Promise.allSettled([stage(chat, conv.id, "a.txt"), stage(chat, conv.id, "b.txt")]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
});

test("a chat deleted while its file is still arriving leaves no file behind", async () => {
  const { chat, bot, conv } = setup();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  async function* body() {
    yield Buffer.from("half");
    await held;
    yield Buffer.from("rest");
  }
  const upload = chat.stage(LOCAL_OWNER, conv.id, "late.txt", body());
  chat.remove(LOCAL_OWNER, conv.id);
  release();
  await assert.rejects(upload, (e: unknown) => e instanceof ChatError && e.code === "not_found");
  assert.deepEqual(attachmentsOnDisk(bot.workspacePath), []);
});

test("zero files per message turns attachments off", async () => {
  const { chat, bot, conv } = setup({ maxFiles: 0 });
  await assert.rejects(stage(chat, conv.id, "a.txt"), invalid);
  assert.deepEqual(attachmentsOnDisk(bot.workspacePath), []);
});

test("a message can only name files waiting in its own conversation, once each", async () => {
  const { chat, conv, prompts } = setup();
  const other = chat.start(LOCAL_OWNER, conv.botId);
  const mine = await stage(chat, conv.id, "mine.txt");
  const theirs = await stage(chat, other.id, "theirs.txt");

  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "hi", { attachments: [theirs] }), invalid);
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "hi", { attachments: ["attachments/deadbeef/other.txt"] }), invalid);
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "hi", { attachments: ["../../etc/passwd"] }), invalid);
  assert.equal(prompts.length, 0);

  const { user } = await chat.send(LOCAL_OWNER, conv.id, "hi", { attachments: [mine, mine] });
  assert.equal(user.attachments.length, 1, "a repeated path is one file");
  await assert.rejects(chat.send(LOCAL_OWNER, conv.id, "again", { attachments: [mine] }), invalid, "a sent file is not waiting any more");
});

test("a removed file is deleted and frees its place; a deleted chat takes its waiting files with it", async () => {
  const { chat, bot, conv } = setup({ maxFiles: 1 });
  const path = await stage(chat, conv.id, "a.txt");
  assert.equal(chat.unstage(LOCAL_OWNER, conv.id, path), true);
  assert.equal(chat.unstage(LOCAL_OWNER, conv.id, path), false);
  assert.ok(!existsSync(join(bot.workspacePath, path)));
  assert.deepEqual(attachmentsOnDisk(bot.workspacePath), []);
  await stage(chat, conv.id, "b.txt");
  chat.remove(LOCAL_OWNER, conv.id);
  assert.deepEqual(attachmentsOnDisk(bot.workspacePath), []);
});

test("an attachments folder that is a link out of the workspace is refused", async () => {
  const { chat, bot, conv } = setup();
  const outside = join(tmp, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(bot.workspacePath, "attachments"));
  await assert.rejects(stage(chat, conv.id, "a.txt"));
  assert.ok(!existsSync(join(outside, "a.txt")));
  assert.deepEqual(readdirSync(outside), []);
});

test("by default a file may be 100 MB and a message may carry 5", () => {
  assert.deepEqual(setup().chat.limits, { maxFiles: 5, maxBytes: 100 * 1024 * 1024 });
});

test("both limits can be lowered", () => {
  assert.deepEqual(setup({ maxFiles: 2, maxBytes: 10 }).chat.limits, { maxFiles: 2, maxBytes: 10 });
});

test("a message without attachments is unchanged", async () => {
  const { chat, prompts, conv } = setup();
  const { user } = await chat.send(LOCAL_OWNER, conv.id, "hello");
  assert.deepEqual(user.attachments, []);
  assert.equal(prompts[0], "You are a helpful bot.\n\nhello");
});
