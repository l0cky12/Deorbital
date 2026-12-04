import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity } from "../src/activity/log.ts";
import { setRule } from "../src/approvals/approvals.ts";
import { createBots, InvalidBot } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createSkills } from "../src/skills/skills.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { HttpError } from "../src/web/http.ts";

let tmp: string;
let skillsDir: string;
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-skills-"));
  skillsDir = join(tmp, "skills");
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  rmSync(tmp, { recursive: true, force: true });
});

function writeSkill(name: string, source: string): void {
  mkdirSync(join(skillsDir, name), { recursive: true });
  writeFileSync(join(skillsDir, name, "SKILL.md"), source);
}
const skill = (name: string, description: string, body: string) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

// ---- the folder ----------------------------------------------------------------------------------------

test("the folder lists valid skills by name and description only, and get returns the body", () => {
  writeSkill("release-notes", skill("release-notes", "Write release notes.", "SECRET-BODY step one"));
  writeSkill("alpha", `---\r\nname: alpha\r\ndescription: "Quoted one"\r\n---\r\nBody A`);
  const skills = createSkills(skillsDir);

  assert.deepEqual(skills.list(), [
    { name: "alpha", description: "Quoted one" },
    { name: "release-notes", description: "Write release notes." },
  ]);
  assert.equal(skills.get("release-notes")!.body, "SECRET-BODY step one");
  assert.equal(skills.get("alpha")!.body, "Body A");
});

test("a missing folder means no skills, and a skill added later shows up with no restart", () => {
  const skills = createSkills(skillsDir);
  assert.deepEqual(skills.list(), []);
  writeSkill("late", skill("late", "Added after start.", "x"));
  assert.deepEqual(skills.list().map((s) => s.name), ["late"]);
});

test("a folder that is not a valid skill is skipped", () => {
  writeSkill("no-header", "just text");
  writeSkill("wrong-name", skill("other-name", "Name differs from folder.", "x"));
  writeSkill("no-description", `---\nname: no-description\n---\nx`);
  writeSkill("long-description", skill("long-description", "d".repeat(501), "x"));
  writeSkill("Bad_Name", skill("Bad_Name", "Uppercase and underscore.", "x"));
  writeSkill("too-big", skill("too-big", "Over the size cap.", "x".repeat(70_000)));
  mkdirSync(join(skillsDir, "empty"));
  writeSkill("good", skill("good", "Fine.", "x"));
  mkdirSync(join(tmp, "elsewhere"));
  writeFileSync(join(tmp, "elsewhere", "SKILL.md"), skill("linked", "Outside the folder.", "x"));
  symlinkSync(join(tmp, "elsewhere"), join(skillsDir, "linked"));

  const skills = createSkills(skillsDir);
  assert.deepEqual(skills.list().map((s) => s.name), ["good"]);
  assert.equal(skills.get("linked"), undefined);
  assert.equal(skills.get("../elsewhere"), undefined);
});

// ---- per-bot toggles and the use_skill tool ------------------------------------------------------------

function setup() {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const make = (name: string, skills: string[], tools: ("workspace_files")[] = []) =>
    bots.create(LOCAL_OWNER, { name, instructions: "Be brief.", selection: { providerId: provider.id, model: "stub" }, tools, skills });
  const skills = createSkills(skillsDir);
  return { db, vault, bots, provider, make, skills, toolbox: createToolbox(db, { skills }) };
}

test("a bot's enabled skills are saved, sorted, and changed with an update; a new bot has none", () => {
  const { bots, make } = setup();
  assert.deepEqual(make("Plain", []).skills, []);
  const bot = make("Scout", ["zeta", "alpha", "alpha"]);
  assert.deepEqual(bot.skills, ["alpha", "zeta"]);
  assert.deepEqual(bots.update(LOCAL_OWNER, bot.id, { skills: ["zeta"] })!.skills, ["zeta"]);
  assert.deepEqual(bots.update(LOCAL_OWNER, bot.id, { name: "Renamed" })!.skills, ["zeta"]);
  assert.throws(() => bots.update(LOCAL_OWNER, bot.id, { skills: ["../etc"] }), InvalidBot);
});

test("every bot is offered every skill in the folder, whatever it stored: names and descriptions in the tool, never the body", async () => {
  writeSkill("release-notes", skill("release-notes", "Write release notes.", "SECRET-BODY"));
  writeSkill("poems", skill("poems", "Write a poem.", "OTHER-BODY"));
  const { toolbox, make, db } = setup();
  const bot = make("Scout", ["release-notes"]);

  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
  const def = set.definitions.find((d) => d.name === "use_skill")!;
  assert.match(def.description, /release-notes: Write release notes\./);
  assert.match(def.description, /poems: Write a poem\./, "a skill the bot never stored is offered too");
  assert.doesNotMatch(JSON.stringify(set.definitions), /SECRET-BODY|OTHER-BODY/);

  assert.deepEqual(JSON.parse(await set.call("use_skill", { name: "release-notes" })), { ok: true, name: "release-notes", instructions: "SECRET-BODY" });
  assert.deepEqual(JSON.parse(await set.call("use_skill", { name: "poems" })), { ok: true, name: "poems", instructions: "OTHER-BODY" });
  assert.equal(JSON.parse(await set.call("use_skill", { name: "missing" })).reason, "invalid_input");
  assert.deepEqual(listActivity(db, { ownerId: LOCAL_OWNER, botId: bot.id }).map((e) => [e.action, (e.detail as { outcome: string }).outcome]), [["use_skill", "ran"], ["use_skill", "ran"]]);
});

test("with no skill in the folder there is no skill tool; a skill deleted from disk is no longer offered or loadable", async () => {
  writeSkill("gone", skill("gone", "Soon deleted.", "x"));
  const { toolbox, make } = setup();
  const bot = make("Scout", ["gone"]);
  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
  rmSync(join(skillsDir, "gone"), { recursive: true });

  assert.equal(JSON.parse(await set.call("use_skill", { name: "gone" })).reason, "not_found");
  assert.ok(!toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!.definitions.some((d) => d.name === "use_skill"));
});

test("skills sit after the bot's other tools", () => {
  writeSkill("a", skill("a", "A.", "x"));
  const { toolbox, make } = setup();
  const set = toolbox.forBot(LOCAL_OWNER, make("Both", [], ["workspace_files"]), undefined, { source: "chat" })!;
  assert.deepEqual(set.definitions.map((d) => d.name), ["web_search", "web_browse", "http_request", "workspace_files", "ask_user", "use_skill"]);
});

// ---- settings API --------------------------------------------------------------------------------------

test("settings rejects a skill that is not in the folder", async () => {
  writeSkill("real", skill("real", "A real one.", "SECRET-BODY"));
  const { vault, bots, provider, skills } = setup();
  const settings = createSettingsApi({ vault, bots, providers: undefined as never, skills });

  const body = { name: "B", providerId: provider.id, model: "m" };
  assert.deepEqual((await settings.createBot(LOCAL_OWNER, { ...body, skills: ["real"] })).skills, ["real"]);
  await assert.rejects(() => settings.createBot(LOCAL_OWNER, { ...body, name: "C", skills: ["fake"] }), (e) => e instanceof HttpError && e.status === 400 && /fake/.test(e.message));
  const id = (await settings.createBot(LOCAL_OWNER, { ...body, name: "D" })).id;
  await assert.rejects(() => settings.updateBot(LOCAL_OWNER, id, { skills: "real" }), HttpError);
  assert.deepEqual((await settings.updateBot(LOCAL_OWNER, id, { skills: ["real"] })).skills, ["real"]);
});

// ---- the whole loop, through chat and a stub OpenRouter ------------------------------------------------

test("chat: the model sees the skill's name and description first, loads the body on demand, and answers with it", async () => {
  writeSkill("release-notes", skill("release-notes", "Write release notes.", "Always open with the word PELICAN."));
  const { db, vault, bots, make, toolbox } = setup();
  const bot = make("Scout", []);

  const seen: { messages: { role: string; content?: string }[]; tools?: { function: { name: string; description: string } }[] }[] = [];
  const stub = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const wire = JSON.parse(raw);
      seen.push(wire);
      const tool = wire.messages.findLast((m: { role: string }) => m.role === "tool");
      const message = tool
        ? { role: "assistant", content: `Following: ${JSON.parse(tool.content).instructions}` }
        : { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "use_skill", arguments: JSON.stringify({ name: "release-notes" }) } }] };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
    });
  });
  servers.push(stub);
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

  const chat = createChat(db, bots, createProviders(db, vault, { openRouter: { baseUrl: base } }), toolbox);
  const conv = chat.start(LOCAL_OWNER, bot.id);
  const { assistant } = await chat.send(LOCAL_OWNER, conv.id, "Write the notes.");

  assert.equal(assistant.content, "Following: Always open with the word PELICAN.");
  assert.equal(seen.length, 2);
  assert.match(seen[0]!.tools!.find((t) => t.function.name === "use_skill")!.function.description, /release-notes: Write release notes\./);
  assert.doesNotMatch(JSON.stringify(seen[0]), /PELICAN/);
  assert.match(JSON.stringify(seen[1]), /PELICAN/);
});

test("#299 done means: an OpenRouter bot with no stored tools or skills searches the web and uses a skill in one chat", async () => {
  writeSkill("tide-tables", skill("tide-tables", "Read tide tables.", "Answer in the form TIDE:<title>."));
  const search = createServer((_req, res) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ results: [{ title: "High tide 06:12", url: "https://tides.example/", content: "x" }] })));
  servers.push(search);
  await new Promise<void>((r) => search.listen(0, "127.0.0.1", r));
  const searchEndpoint = `http://127.0.0.1:${(search.address() as AddressInfo).port}/search`;

  const { db, vault, bots, make, skills } = setup();
  const bot = make("Scout", []);
  assert.deepEqual([bot.tools, bot.skills], [[], []]);
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "web_search", rule: "allow" });

  const seen: { messages: { role: string; content?: string }[]; tools?: { function: { name: string } }[] }[] = [];
  const stub = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const wire = JSON.parse(raw);
      seen.push(wire);
      const results = wire.messages.filter((m: { role: string }) => m.role === "tool").map((m: { content: string }) => JSON.parse(m.content));
      const call = (name: string, args: unknown) => ({ role: "assistant", content: null, tool_calls: [{ id: `c${results.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
      const message =
        results.length === 0
          ? call("web_search", { query: "tide today" })
          : results.length === 1
            ? call("use_skill", { name: "tide-tables" })
            : { role: "assistant", content: `${results[1].instructions} | ${results[0].result.results[0].title}` };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
    });
  });
  servers.push(stub);
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

  const toolbox = createToolbox(db, { skills, web: { searchEndpoint } });
  const chat = createChat(db, bots, createProviders(db, vault, { openRouter: { baseUrl: base } }), toolbox);
  const { assistant } = await chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, bot.id).id, "When is high tide?");

  const offered = seen[0]!.tools!.map((t) => t.function.name);
  assert.ok(offered.includes("web_search") && offered.includes("use_skill"), `offered: ${offered.join(", ")}`);
  assert.ok(!offered.includes("computer"), "the removed computer tool is never offered");
  assert.equal(assistant.content, "Answer in the form TIDE:<title>. | High tide 06:12");
  assert.deepEqual(listActivity(db, { ownerId: LOCAL_OWNER, botId: bot.id }).map((e) => [e.action, (e.detail as { outcome: string }).outcome]).reverse(), [["web_search", "ran"], ["use_skill", "ran"]]);
});
