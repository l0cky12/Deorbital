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

type Fields = { name: string; instructions: string; providerId: string; model: string; tools: string[]; skills: string[] };
type Lists = { tools: string[]; skills: string[] };
type Model = { botChanges(stored: Fields, fields: Omit<Fields, "skills"> & { skills?: string[] }, current?: Lists): Record<string, unknown> };
/** The bot form's model, run as the page has it: the block between its markers, with no DOM. */
function model(): Model {
  const start = PAGE.indexOf("// bot form model: start");
  const end = PAGE.indexOf("// bot form model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot form model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ botChanges })`) as Model;
}
const local = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** What the panel's fields hold: the Computer switch, and nothing for the other tools or the skills. */
const shown = (bot: Fields, computer: boolean) => ({ ...bot, tools: computer ? ["computer"] : [], skills: undefined });

const STORED: Fields = { name: "Helper", instructions: "Be brief.", providerId: "p1", model: "sonnet", tools: ["memory"], skills: ["triage"] };

test("the panel has one tool switch, Computer, and no Tools or Skills switches", () => {
  const open = PAGE.indexOf('<aside id="bot-panel"');
  const panel = PAGE.slice(open, PAGE.indexOf("</aside>", open));
  assert.doesNotMatch(panel, /Tools it may use|Skills it may use/);
  assert.doesNotMatch(panel, /id="panel-skills/);
  assert.match(panel, /<div id="panel-tools" class="bf-switches"><\/div>/);
  const render = PAGE.slice(PAGE.indexOf("function renderPanelChoices"), PAGE.indexOf("/** Reads the selected bot and the providers fresh into the panel."));
  assert.equal(render.match(/switchRow\(/g)?.length, 1, "it draws one switch");
  assert.match(render, /switchRow\("computer", bot\.tools\.includes\("computer"\)/);
  assert.doesNotMatch(PAGE, /\/api\/tools|\/api\/skills/, "the page no longer asks for the lists it offered");
});

test("an edit sends the tools only when the Computer switch changed, and never sends skills", () => {
  const { botChanges } = model();
  assert.deepEqual(local(botChanges(STORED, shown(STORED, false))), {}, "a stored grant other than computer is no change");
  assert.deepEqual(local(botChanges(STORED, shown(STORED, true))), { tools: ["memory", "computer"] }, "turning Computer on keeps the stored list and adds it");
  const on = { ...STORED, tools: ["memory", "computer"] };
  assert.deepEqual(local(botChanges(on, shown(on, false))), { tools: ["memory"] }, "turning it off removes only computer");
  assert.deepEqual(local(botChanges(STORED, { ...shown(STORED, false), name: "Scout" })), { name: "Scout" }, "a name change leaves the list alone");
});

test("a grant changed elsewhere since the panel loaded stays as it is when Computer is saved", () => {
  const { botChanges } = model();
  const loaded: Fields = { ...STORED, tools: ["memory", "web_search"] };
  const now: Lists = { tools: ["web_search"], skills: [] };
  assert.deepEqual(local(botChanges(loaded, shown(loaded, true), now)), { tools: ["web_search", "computer"] });
  const onNow: Lists = { tools: ["computer"], skills: [] };
  assert.deepEqual(local(botChanges(loaded, shown(loaded, false), onNow)), {}, "the switch shows off and the person left it off");
});

/** The panel form carries laptop fields as typed, not the bot's stored settings that `{ ...bot }` brings along. */
const noLaptop = <T extends object>(fields: T): T => ({ ...fields, computer: undefined });

test("what the panel sends for Computer is what the server stores, and stored tools and skills stay as they were", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-panel-tools-"));
  const db = openDb(join(tmp, "app.db"));
  try {
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
    const unused = (): never => {
      throw new Error("not used by this test");
    };
    const skills = { list: () => [{ name: "triage", description: "Sort incoming mail" }] };
    const settings = createSettingsApi({ vault, bots, skills, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } });
    const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
    const made = await settings.createBot(LOCAL_OWNER, { name: "Helper", instructions: "Be brief.", providerId: provider.id, model: "m", tools: ["memory"], skills: ["triage"] });
    const before = local(settings.getBot(LOCAL_OWNER, made.id));
    const stored: Fields = { name: before.name, instructions: before.instructions, providerId: before.providerId, model: before.model, tools: before.tools, skills: before.skills };

    const after = local(await settings.updateBot(LOCAL_OWNER, made.id, model().botChanges(stored, noLaptop(shown(stored, true)))));
    assert.deepEqual(after.tools, ["memory", "computer"], "Computer is on, and the stored memory grant is kept");
    assert.deepEqual(after.skills, ["triage"], "the stored skills are kept");
    assert.deepEqual({ ...after, tools: before.tools }, before, "nothing else about the bot changed");

    const was: Fields = { ...stored, ...after };
    const off = local(await settings.updateBot(LOCAL_OWNER, made.id, model().botChanges(was, noLaptop(shown(was, false)), local(settings.getBot(LOCAL_OWNER, made.id)))));
    assert.deepEqual([off.tools, off.skills], [["memory"], ["triage"]], "turning Computer off removes only computer");
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
