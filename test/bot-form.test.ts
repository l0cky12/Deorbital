import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createBots } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");

type Fields = { name: string; instructions: string; providerId: string; model: string };
/** What the panel reads: the four fields and the tools and skills switched on, in the order the switches are listed. */
type Edit = Fields & { tools: string[]; skills: string[] };
type Model = { botBody(fields: Fields): Record<string, unknown>; botChanges(stored: Edit, fields: Edit): Record<string, unknown> };
/** The bot form's model, run as the page has it: the block between its markers, with no DOM. */
function model(): Model {
  const start = PAGE.indexOf("// bot form model: start");
  const end = PAGE.indexOf("// bot form model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot form model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ botBody, botChanges })`) as Model;
}
const m = model();
const local = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

test("the plus button in the sidebar opens the form on this page and never links to Settings", () => {
  const plus = PAGE.match(/<[a-z]+\s[^>]*\bid="new"[^>]*>/)?.[0];
  assert.ok(plus, "the sidebar has an Add a bot control");
  assert.doesNotMatch(plus, /\bhref=/, "the control is not a link");
  assert.match(plus, /aria-label="Add a bot"/);
  assert.doesNotMatch(PAGE, /\/settings\?new=1/, "nothing on the page sends you to Settings to make a bot");
  assert.doesNotMatch(PAGE, /\/settings#bot-form/, "the first-run step does not either");
});

test("no two elements on the page share an id, so the form's status line is the one the script writes to", () => {
  const ids = [...PAGE.slice(0, PAGE.indexOf("<script>\n\"use strict\"")).matchAll(/\sid="([^"]+)"/g)].map((x) => x[1]);
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(twice, []);
});

const FIELDS = { name: "Helper", instructions: "Be brief.", providerId: "p1", model: "sonnet" };

test("the form asks for a name, instructions, provider and model, and nothing else", () => {
  const ids = [...PAGE.slice(PAGE.indexOf('<dialog id="bot-dialog"'), PAGE.indexOf("</dialog>", PAGE.indexOf('<dialog id="bot-dialog"')))
    .matchAll(/<(?:input|textarea|select)\b[^>]*\bid="([^"]+)"/g)].map((x) => x[1]);
  assert.deepEqual(ids, ["bot-name", "bot-instructions", "bot-provider", "bot-model"]);
});

test("a new bot is sent with those four fields and starts with no tools and no skills", () => {
  assert.deepEqual(local(m.botBody(FIELDS)), { ...FIELDS, tools: [], skills: [] });
});

test("what the form sends is what the server stores: the bot is created with no tools and the default laptop limits", () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-bot-form-"));
  const db = openDb(join(tmp, "app.db"));
  try {
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
    const unused = (): never => {
      throw new Error("not used by this test");
    };
    const settings = createSettingsApi({ vault, bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } });
    const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
    const made = settings.createBot(LOCAL_OWNER, m.botBody({ ...FIELDS, providerId: provider.id }));
    const stored = settings.getBot(LOCAL_OWNER, made.id);
    assert.equal(stored.name, "Helper");
    assert.equal(stored.instructions, "Be brief.");
    assert.equal(stored.model, "sonnet");
    assert.equal(stored.providerId, provider.id);
    assert.deepEqual([...stored.tools], []);
    assert.deepEqual([...stored.skills], []);
    assert.deepEqual(local(stored.computer), { deviceId: null, maxSteps: 30, maxMinutes: 15, maxSpendUsd: 0.25, allowedApps: [] });
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

const EDIT = { ...FIELDS, tools: ["http_request", "memory"], skills: ["triage"] };

test("an edit sends only what changed, and nothing when nothing did", () => {
  assert.deepEqual(local(m.botChanges(EDIT, EDIT)), {});
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, name: "  Helper  " })), {}, "the server trims a name, so a padded copy of the same name is no change");
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, name: "Scout" })), { name: "Scout" });
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, providerId: "p2", model: "opus" })), { providerId: "p2", model: "opus" });
});

test("an edit sends the tools only when the set of tools changed, as the whole list switched on", () => {
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, tools: ["memory", "http_request"] })), {}, "the same tools in another order are no change");
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, tools: ["http_request", "memory", "computer"] })), { tools: ["http_request", "memory", "computer"] });
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, tools: ["memory"] })), { tools: ["memory"] });
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, tools: [] })), { tools: [] }, "switching every tool off sends an empty list");
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, tools: ["http_request", "ask_user"] })), { tools: ["http_request", "ask_user"] }, "one off and one on, same count");
});

test("an edit sends the skills only when the set of skills changed, as the whole list switched on", () => {
  const two = { ...EDIT, skills: ["triage", "digest"] };
  assert.deepEqual(local(m.botChanges(two, { ...two, skills: ["digest", "triage"] })), {}, "the same skills in another order are no change");
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, skills: ["triage", "digest"] })), { skills: ["triage", "digest"] });
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, skills: [] })), { skills: [] });
  assert.deepEqual(local(m.botChanges(EDIT, { ...EDIT, name: "Scout", skills: [] })), { name: "Scout", skills: [] }, "and with a rename, both go");
});

const LAPTOP = { deviceId: "laptop-1", maxSteps: 77, maxMinutes: 33, maxSpendUsd: 1.5, allowedApps: [{ app: "gedit" }, { app: "firefox", title: "GitHub" }] };
type Settings = ReturnType<typeof createSettingsApi>;
/**
 * A bot with tools, the skill "triage" and the computer tool on, with its own laptop limits, in a throwaway app whose
 * skills folder has "triage" and "digest". `run` gets the settings API and the bot as the API shows it.
 */
function withDriver(run: (settings: Settings, before: ReturnType<Settings["getBot"]>) => void): void {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-bot-edit-"));
  const db = openDb(join(tmp, "app.db"));
  try {
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
    const unused = (): never => {
      throw new Error("not used by this test");
    };
    const skills = { dir: join(tmp, "skills"), list: () => [{ name: "triage", description: "Sort incoming mail" }, { name: "digest", description: "Sum up a day" }] };
    const settings = createSettingsApi({ vault, bots, skills, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } });
    const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
    db.prepare("INSERT INTO devices (id, owner_id, name, platform, secret, created_at) VALUES ('laptop-1', ?, 'Test laptop', 'Linux', x'00', '2026-12-02T10:00:00Z')").run(LOCAL_OWNER);
    const made = settings.createBot(LOCAL_OWNER, {
      name: "Driver",
      instructions: "Handle the laptop.",
      providerId: provider.id,
      model: "sonnet",
      tools: ["http_request", "memory", "computer"],
      skills: ["triage"],
      computer: LAPTOP,
    });
    const before = local(settings.getBot(LOCAL_OWNER, made.id));
    assert.deepEqual(before.tools, ["http_request", "memory", "computer"], "the bot starts with the tools the test checks for");
    assert.deepEqual(before.skills, ["triage"]);
    assert.deepEqual(before.computer, LAPTOP);
    run(settings, before);
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}
/** What the panel shows for `bot`: its four fields and the tools and skills switched on. */
const shown = (bot: Edit): Edit => ({ name: bot.name, instructions: bot.instructions, providerId: bot.providerId, model: bot.model, tools: [...bot.tools], skills: [...bot.skills] });

test("renaming a bot with tools, a skill and the computer tool on, through the form's own request, changes the name and nothing else", () => {
  withDriver((settings, before) => {
    const changes = m.botChanges(before, { ...shown(before), name: "Renamed" });
    assert.deepEqual(local(changes), { name: "Renamed" });
    const after = local(settings.updateBot(LOCAL_OWNER, before.id, changes));

    assert.equal(after.name, "Renamed");
    assert.deepEqual(after.tools, before.tools);
    assert.deepEqual(after.skills, before.skills);
    assert.deepEqual(after.computer, LAPTOP);
    assert.deepEqual({ ...after, name: before.name }, before, "every other field of the bot, as the API shows it, is the same");
    assert.deepEqual(local(settings.getBot(LOCAL_OWNER, before.id)), after, "and it is what is stored");
  });
});

test("what the panel sends for tools and skills is what the server stores, and the laptop limits and every other field stay", () => {
  withDriver((settings, before) => {
    // Memory switched off, and the skill "digest" on, as the switches list them.
    const changes = m.botChanges(before, { ...shown(before), tools: ["http_request", "computer"], skills: ["triage", "digest"] });
    assert.deepEqual(local(changes), { tools: ["http_request", "computer"], skills: ["triage", "digest"] });
    const after = local(settings.updateBot(LOCAL_OWNER, before.id, changes));

    const sorted = (names: readonly string[]): string[] => [...names].sort();
    assert.deepEqual(sorted(after.tools), ["computer", "http_request"], "the server keeps the set it was sent; its order is its own");
    assert.deepEqual(sorted(after.skills), ["digest", "triage"]);
    assert.deepEqual(after.computer, LAPTOP, "the request has no laptop settings, so the stored ones stay");
    assert.deepEqual({ ...after, tools: before.tools, skills: before.skills }, before, "every other field of the bot, as the API shows it, is the same");
    assert.deepEqual(local(settings.getBot(LOCAL_OWNER, before.id)), after, "and it is what is stored");

    // Back to how it was: the panel now holds the server's answer, and switching both back sends both back.
    const undo = m.botChanges(after, { ...shown(after), tools: ["http_request", "memory", "computer"], skills: ["triage"] });
    assert.deepEqual(local(undo), { tools: ["http_request", "memory", "computer"], skills: ["triage"] });
    assert.deepEqual(local(settings.updateBot(LOCAL_OWNER, before.id, undo)), before);
  });
});
