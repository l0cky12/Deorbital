import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createBots } from "../src/bots/bots.ts";
import { TOOLS } from "../src/bots/tools.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");

type Fields = { name: string; instructions: string; providerId: string; model: string; tools: string[]; skills: string[] };
type Lists = { tools: string[]; skills: string[] };
type Model = { TOOL_LABEL: Record<string, string>; botChanges(stored: Fields, fields: Fields, current?: Lists): Record<string, unknown> };
/** The bot form's model, run as the page has it: the block between its markers, with no DOM. */
function model(): Model {
  const start = PAGE.indexOf("// bot form model: start");
  const end = PAGE.indexOf("// bot form model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot form model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ TOOL_LABEL, botChanges })`) as Model;
}
const local = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

const STORED: Fields = { name: "Helper", instructions: "Be brief.", providerId: "p1", model: "sonnet", tools: ["memory"], skills: ["triage"] };

test("the panel lists the tools and the skills a bot may use, as switches the page fills in", () => {
  const open = PAGE.indexOf('<aside id="bot-panel"');
  const panel = PAGE.slice(open, PAGE.indexOf("</aside>", open));
  assert.match(panel, /Tools it may use/);
  assert.match(panel, /Skills it may use/);
  for (const id of ["panel-tools", "panel-skills"]) assert.match(panel, new RegExp(`id="${id}"[^>]*role="group"`), `${id} is a labelled group of switches`);
});

test("every tool the server knows has a plain name in the panel, so none shows as a code word", () => {
  assert.deepEqual(Object.keys(model().TOOL_LABEL).sort(), [...TOOLS].sort());
});

test("an edit sends the tools or the skills only when that list changed, and the two lists are the only fields it adds", () => {
  const { botChanges } = model();
  assert.deepEqual(local(botChanges(STORED, STORED)), {});
  assert.deepEqual(local(botChanges(STORED, { ...STORED, tools: ["memory", "web_search"] })), { tools: ["memory", "web_search"] });
  assert.deepEqual(local(botChanges(STORED, { ...STORED, skills: ["summarise", "triage"] })), { skills: ["triage", "summarise"] }, "the saved list keeps the grants it had and adds the new one");
  assert.deepEqual(local(botChanges(STORED, { ...STORED, tools: [], skills: [] })), { tools: [], skills: [] }, "switching the last one off is a change too");
  assert.deepEqual(local(botChanges(STORED, { ...STORED, name: "Scout" })), { name: "Scout" }, "a name change leaves the lists alone");
});

test("a grant revoked elsewhere since the panel loaded stays revoked when another switch is saved", () => {
  const { botChanges } = model();
  const loaded: Fields = { ...STORED, tools: ["memory", "web_search"], skills: ["triage"] };
  const now: Lists = { tools: ["web_search"], skills: [] };
  assert.deepEqual(local(botChanges(loaded, { ...loaded, tools: ["memory", "web_search", "http_request"] }, now)), { tools: ["web_search", "http_request"] }, "Memory was revoked in another tab, and only HTTP is added");
  assert.deepEqual(local(botChanges(loaded, { ...loaded, tools: ["memory"] }, now)), { tools: [] }, "a switch turned off is off, whether or not it was still on");
  assert.deepEqual(local(botChanges(loaded, { ...loaded, name: "Scout" }, now)), { name: "Scout" }, "a list the person did not touch is not sent at all");
});

test("the order the switches were turned on in is no change", () => {
  const { botChanges } = model();
  const two: Fields = { ...STORED, tools: ["memory", "web_search"], skills: ["summarise", "triage"] };
  assert.deepEqual(local(botChanges(two, { ...two, tools: ["web_search", "memory"], skills: ["triage", "summarise"] })), {});
});

/** The panel form carries laptop fields as typed, not the bot's stored settings that `{ ...bot }` brings along. */
const noLaptop = <T extends object>(fields: T): T => ({ ...fields, computer: undefined });

test("what the panel sends for tools and skills is what the server stores, and the rest of the bot stays as it was", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-panel-tools-"));
  const db = openDb(join(tmp, "app.db"));
  try {
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
    const unused = (): never => {
      throw new Error("not used by this test");
    };
    const skills = {
      dir: join(tmp, "skills"),
      list: () => [
        { name: "summarise", description: "Write a short summary" },
        { name: "triage", description: "Sort incoming mail" },
      ],
    };
    const settings = createSettingsApi({ vault, bots, skills, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } });
    const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
    const made = await settings.createBot(LOCAL_OWNER, { name: "Helper", instructions: "Be brief.", providerId: provider.id, model: "sonnet", tools: [], skills: [] });
    const before = local(settings.getBot(LOCAL_OWNER, made.id));
    assert.deepEqual([before.tools, before.skills], [[], []], "the bot starts with nothing switched on");

    const stored: Fields = { name: before.name, instructions: before.instructions, providerId: before.providerId, model: before.model, tools: before.tools, skills: before.skills };
    const sent = model().botChanges(stored, { ...stored, tools: ["web_search", "memory"], skills: ["triage"] });
    const after = local(await settings.updateBot(LOCAL_OWNER, made.id, sent));

    assert.deepEqual(after.tools, ["web_search", "memory"], "the tool is on");
    assert.deepEqual(after.skills, ["triage"], "the skill is on");
    assert.deepEqual({ ...after, tools: before.tools, skills: before.skills }, before, "nothing else about the bot changed");
    assert.deepEqual(local(settings.getBot(LOCAL_OWNER, made.id)), after, "and it is what is stored, as a reload reads it");

    settings.updateBot(LOCAL_OWNER, made.id, { tools: ["web_search"] }); // revoked in another tab after the panel loaded
    const loaded: Fields = { ...stored, ...after };
    const nowBot = local(settings.getBot(LOCAL_OWNER, made.id));
    const kept = local(await settings.updateBot(LOCAL_OWNER, made.id, model().botChanges(loaded, noLaptop({ ...loaded, tools: ["web_search", "memory", "http_request"] }), nowBot)));
    assert.deepEqual(kept.tools, ["web_search", "http_request"], "saving one more switch leaves the revoked grant revoked");

    const was: Fields = { ...stored, ...kept };
    const off = local(await settings.updateBot(LOCAL_OWNER, made.id, model().botChanges(was, noLaptop({ ...was, tools: ["web_search"], skills: [] }), local(settings.getBot(LOCAL_OWNER, made.id)))));
    assert.deepEqual([off.tools, off.skills], [["web_search"], []], "switching a tool and the skill off is stored too");
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
