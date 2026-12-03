import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { InvalidBot, createBots, type BotId } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const BOB = "bob" as OwnerId;

let tmp: string;
let dbPath: string;
let root: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-bots-"));
  dbPath = join(tmp, "app.db");
  root = join(tmp, "workspaces");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup(workspacesRoot = root) {
  const db = openDb(dbPath);
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot });
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const codex = vault.add(LOCAL_OWNER, { name: "codex", kind: "codex_cli" });
  const bobsClaude = vault.add(BOB, { name: "claude", kind: "claude_cli" });
  const input = (over = {}) => ({
    name: "Researcher",
    instructions: "Find things out.",
    selection: { providerId: claude.id, model: "sonnet" },
    tools: ["web_search"] as const,
    ...over,
  });
  return { db, vault, bots, claude, codex, bobsClaude, input };
}

const workspaces = () => (existsSync(root) ? readdirSync(root) : []);

test("a created bot gets a plain workspace directory of its own and comes back with everything it was given", () => {
  const { bots, claude, input } = setup();
  const bot = bots.create(LOCAL_OWNER, input({ tools: ["workspace_files", "web_search", "web_search"] }));

  assert.equal(bot.name, "Researcher");
  assert.equal(bot.instructions, "Find things out.");
  assert.deepEqual(bot.selection, { providerId: claude.id, model: "sonnet" });
  assert.deepEqual(bot.tools, ["web_search", "workspace_files"], "tools are deduplicated and in a fixed order");
  assert.deepEqual(bots.get(LOCAL_OWNER, bot.id), bot);
  assert.deepEqual(bots.list(LOCAL_OWNER), [bot]);

  assert.ok(isAbsolute(bot.workspacePath));
  assert.equal(bot.workspacePath, join(root, bot.id));
  assert.ok(statSync(bot.workspacePath).isDirectory());
  assert.deepEqual(readdirSync(bot.workspacePath), [], "an empty plain directory: no .git, no files");

  const second = bots.create(LOCAL_OWNER, input({ name: "Writer" }));
  assert.notEqual(second.workspacePath, bot.workspacePath);
});

test("bots survive a restart", () => {
  const first = setup();
  const bot = first.bots.create(LOCAL_OWNER, first.input());
  first.db.close();

  const db = openDb(dbPath);
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  assert.deepEqual(createBots(db, vault, { workspacesRoot: root }).get(LOCAL_OWNER, bot.id), bot);
});

test("invalid bots are rejected with a message the caller can show, and leave no row and no directory", () => {
  const { bots, bobsClaude, input, db } = setup();
  const bad: [string, object, RegExp][] = [
    ["empty name", { name: "   " }, /needs a name/],
    ["long name", { name: "x".repeat(81) }, /at most 80/],
    ["empty model", { selection: { providerId: input().selection.providerId, model: " " } }, /needs a model/],
    ["unknown tool", { tools: ["shell"] }, /unknown tool: shell/],
    ["provider that is not in the vault", { selection: { providerId: "nope" as never, model: "m" } }, /not in your vault/],
    ["another owner's provider", { selection: { providerId: bobsClaude.id, model: "m" } }, /not in your vault/],
  ];
  for (const [label, over, message] of bad) {
    assert.throws(() => bots.create(LOCAL_OWNER, input(over)), (e) => e instanceof InvalidBot && message.test(e.message), label);
  }
  assert.deepEqual(workspaces(), []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM bots").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM bot_tools").get()?.n, 0);
});

test("names are unique per owner, not across owners", () => {
  const { bots, bobsClaude, input } = setup();
  bots.create(LOCAL_OWNER, input());
  assert.throws(() => bots.create(LOCAL_OWNER, input({ name: " Researcher " })), /already have a bot named "Researcher"/);
  bots.create(BOB, input({ selection: { providerId: bobsClaude.id, model: "sonnet" } }));
  assert.equal(bots.list(BOB).length, 1);
});

test("one owner cannot see, change, or delete another owner's bot", () => {
  const { bots, db, input } = setup();
  const mine = bots.create(LOCAL_OWNER, input());

  assert.equal(bots.get(BOB, mine.id), undefined);
  assert.deepEqual(bots.list(BOB), []);
  assert.equal(bots.update(BOB, mine.id, { name: "Hijacked" }), undefined);
  assert.equal(bots.remove(BOB, mine.id), undefined);
  assert.equal(bots.get(LOCAL_OWNER, mine.id)?.name, "Researcher");
  assert.ok(existsSync(mine.workspacePath));

  // The database enforces it too, without the module.
  assert.throws(
    () => db.prepare("INSERT INTO bots (id, owner_id, name, instructions, provider_id, model, workspace_path) VALUES ('x', ?, 'x', '', ?, 'm', '/x')").run(BOB, mine.selection.providerId),
    /FOREIGN KEY/,
  );
});

test("editing changes the fields given, switches model and provider, and never moves the workspace", () => {
  const { bots, claude, codex, input } = setup();
  const bot = bots.create(LOCAL_OWNER, input());

  const renamed = bots.update(LOCAL_OWNER, bot.id, { name: "Scout", instructions: "Be brief.", tools: ["http_request", "web_browse"] })!;
  assert.equal(renamed.name, "Scout");
  assert.equal(renamed.instructions, "Be brief.");
  assert.deepEqual(renamed.tools, ["web_browse", "http_request"]);
  assert.deepEqual(renamed.selection, bot.selection, "fields not in the patch are unchanged");

  const opus = bots.update(LOCAL_OWNER, bot.id, { selection: { providerId: claude.id, model: "opus" } })!;
  assert.equal(opus.selection.model, "opus");
  const onCodex = bots.update(LOCAL_OWNER, bot.id, { selection: { providerId: codex.id, model: "gpt-6.2-sol" } })!;
  assert.deepEqual(onCodex.selection, { providerId: codex.id, model: "gpt-6.2-sol" });

  assert.equal(onCodex.workspacePath, bot.workspacePath);
  assert.equal(onCodex.createdAt, bot.createdAt);
  assert.deepEqual(bots.update(LOCAL_OWNER, bot.id, { tools: [] })!.tools, []);
  assert.equal(bots.update(LOCAL_OWNER, "missing" as BotId, { name: "x" }), undefined);
});

test("a rejected edit changes nothing, even the parts that were valid", () => {
  const { bots, bobsClaude, input } = setup();
  const bot = bots.create(LOCAL_OWNER, input({ tools: ["web_search"] }));
  const other = bots.create(LOCAL_OWNER, input({ name: "Other" }));

  for (const patch of [
    { name: "Renamed", tools: ["shell" as never] },
    { name: "Renamed", selection: { providerId: bobsClaude.id, model: "m" } },
    { name: "Other" },
    { name: "" },
  ]) {
    assert.throws(() => bots.update(LOCAL_OWNER, bot.id, patch), InvalidBot);
  }
  assert.deepEqual(bots.get(LOCAL_OWNER, bot.id), bot);
  assert.equal(bots.update(LOCAL_OWNER, other.id, { name: "Other" })?.name, "Other", "keeping its own name is not a clash");
});

test("deleting a bot removes it and its tool grants but keeps its workspace files", () => {
  const { bots, db, input } = setup();
  const bot = bots.create(LOCAL_OWNER, input({ tools: ["web_search", "http_request"] }));
  writeFileSync(join(bot.workspacePath, "notes.md"), "keep me");

  assert.deepEqual(bots.remove(LOCAL_OWNER, bot.id), bot, "returns the bot so the caller can say where its files are");
  assert.equal(bots.get(LOCAL_OWNER, bot.id), undefined);
  assert.equal(db.prepare("SELECT count(*) AS n FROM bot_tools").get()?.n, 0);
  assert.equal(readFileSync(join(bot.workspacePath, "notes.md"), "utf8"), "keep me");
  assert.equal(bots.remove(LOCAL_OWNER, bot.id), undefined);
});

test("a provider that a bot uses cannot leave the vault until the bot is gone", () => {
  const { bots, vault, claude, codex, input } = setup();
  const bot = bots.create(LOCAL_OWNER, input());

  assert.throws(() => vault.remove(LOCAL_OWNER, claude.id), /FOREIGN KEY/);
  assert.equal(vault.remove(LOCAL_OWNER, codex.id), true, "an unused provider can go");
  bots.remove(LOCAL_OWNER, bot.id);
  assert.equal(vault.remove(LOCAL_OWNER, claude.id), true);
});

test("if the workspace cannot be made, the bot is not created", () => {
  writeFileSync(join(tmp, "a-file"), "not a directory");
  const { bots, db, input } = setup(join(tmp, "a-file", "workspaces"));
  assert.throws(() => bots.create(LOCAL_OWNER, input()), /ENOTDIR/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM bots").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM bot_tools").get()?.n, 0);
});

test("the workspaces root must be absolute", () => {
  const db = openDb(dbPath);
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  assert.throws(() => createBots(db, vault, { workspacesRoot: "relative/dir" }), /absolute/);
  mkdirSync(root);
});

test("a bot whose name is over the limit, from before it was enforced, can still be edited, but cannot be renamed to another long name", () => {
  const { bots, db, input } = setup();
  const bot = bots.create(LOCAL_OWNER, input());
  const long = "L".repeat(150);
  db.prepare("UPDATE bots SET name = ? WHERE id = ?").run(long, bot.id);
  const edited = bots.update(LOCAL_OWNER, bot.id, { instructions: "Changed." });
  assert.equal(edited?.name, long);
  assert.equal(edited?.instructions, "Changed.");
  assert.throws(() => bots.update(LOCAL_OWNER, bot.id, { name: "M".repeat(100) }), /at most 80/);
  assert.equal(bots.update(LOCAL_OWNER, bot.id, { name: "Short" })?.name, "Short");
});

test("a bot can store a backup model, a bot without one has none, and a bot save that leaves it out keeps it", () => {
  const { bots, claude, codex, input } = setup();
  const plain = bots.create(LOCAL_OWNER, input({ name: "Plain" }));
  assert.equal(plain.backup, null);

  const bot = bots.create(LOCAL_OWNER, input({ backup: { providerId: codex.id, model: " gpt-6.2-sol " } }));
  assert.deepEqual(bot.backup, { providerId: codex.id, model: "gpt-6.2-sol" });
  assert.deepEqual(bots.get(LOCAL_OWNER, bot.id)?.backup, bot.backup);
  assert.equal(bots.get(LOCAL_OWNER, plain.id)?.backup, null, "another bot is unaffected");

  assert.deepEqual(bots.update(LOCAL_OWNER, bot.id, { name: "Renamed" })!.backup, bot.backup, "left out, it stays");
  const moved = bots.update(LOCAL_OWNER, bot.id, { backup: { providerId: claude.id, model: "opus" } })!;
  assert.deepEqual(moved.backup, { providerId: claude.id, model: "opus" });
  assert.equal(bots.update(LOCAL_OWNER, bot.id, { backup: null })!.backup, null, "null clears it");
  assert.equal(bots.get(LOCAL_OWNER, bot.id)?.backup, null);
});

test("a backup must name a model and a provider in the owner's own vault, and a refused one changes nothing", () => {
  const { bots, bobsClaude, codex, input } = setup();
  const bot = bots.create(LOCAL_OWNER, input({ backup: { providerId: codex.id, model: "gpt-6.2-sol" } }));
  const bad = { providerId: bobsClaude.id, model: "sonnet" };
  assert.throws(() => bots.update(LOCAL_OWNER, bot.id, { name: "New", backup: bad }), (e) => e instanceof InvalidBot && /backup provider is not in your vault/.test(e.message));
  assert.throws(() => bots.update(LOCAL_OWNER, bot.id, { backup: { providerId: codex.id, model: "  " } }), (e) => e instanceof InvalidBot && /backup needs a model/.test(e.message));
  assert.throws(() => bots.create(LOCAL_OWNER, input({ name: "Other", backup: bad })), InvalidBot);
  assert.deepEqual(bots.get(LOCAL_OWNER, bot.id)?.backup, { providerId: codex.id, model: "gpt-6.2-sol" });
  assert.equal(bots.get(LOCAL_OWNER, bot.id)?.name, "Researcher");
});

test("removing the backup's provider clears the backup and keeps the bot; deleting the bot deletes its backup", () => {
  const { bots, vault, db, codex, input } = setup();
  const bot = bots.create(LOCAL_OWNER, input({ backup: { providerId: codex.id, model: "gpt-6.2-sol" } }));
  assert.equal(vault.remove(LOCAL_OWNER, codex.id), true);
  const kept = bots.get(LOCAL_OWNER, bot.id)!;
  assert.deepEqual([kept.name, kept.backup], ["Researcher", null]);

  const second = bots.create(LOCAL_OWNER, input({ name: "Second", backup: { providerId: bot.selection.providerId, model: "opus" } }));
  bots.remove(LOCAL_OWNER, second.id);
  assert.equal((db.prepare("SELECT count(*) AS n FROM bot_backups").get() as { n: number }).n, 0);
});

test("a bot keeps a description of up to 2,000 characters, empty until one is given, and an edit can change or clear it", () => {
  const { bots, input } = setup();
  assert.equal(bots.create(LOCAL_OWNER, input()).description, "", "no description given, none stored");

  const bot = bots.create(LOCAL_OWNER, input({ name: "Described", description: "Finds papers.\nSecond line." }));
  assert.equal(bot.description, "Finds papers.\nSecond line.");
  assert.equal(bots.get(LOCAL_OWNER, bot.id)!.description, "Finds papers.\nSecond line.");
  assert.equal(bots.create(LOCAL_OWNER, input({ name: "Longest", description: "x".repeat(2000) })).description.length, 2000);

  assert.equal(bots.update(LOCAL_OWNER, bot.id, { name: "Renamed" })!.description, "Finds papers.\nSecond line.", "an edit that leaves it out keeps it");
  assert.equal(bots.update(LOCAL_OWNER, bot.id, { description: "New note." })!.description, "New note.");
  assert.equal(bots.update(LOCAL_OWNER, bot.id, { description: "" })!.description, "", "an empty description clears it");
});

test("a description over 2,000 characters is refused on create and on update, and nothing changes", () => {
  const { bots, input } = setup();
  const tooLong = "x".repeat(2001);
  assert.throws(() => bots.create(LOCAL_OWNER, input({ description: tooLong })), (e) => e instanceof InvalidBot && /description is at most 2000 characters/.test(e.message));
  assert.deepEqual(bots.list(LOCAL_OWNER), []);
  assert.deepEqual(workspaces(), [], "no folder is left behind");

  const bot = bots.create(LOCAL_OWNER, input({ description: "kept" }));
  assert.throws(() => bots.update(LOCAL_OWNER, bot.id, { description: tooLong }), InvalidBot);
  assert.equal(bots.get(LOCAL_OWNER, bot.id)!.description, "kept");
});
