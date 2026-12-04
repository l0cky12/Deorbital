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

type Fields = { name: string; description: string; instructions: string; providerId: string; model: string; color: string | null; toolScope?: string[] | null };
type Model = {
  TOOL_LABEL: Record<string, string>;
  botChanges(stored: Fields, fields: Fields): Record<string, unknown>;
  scopeSummary(scope: string[] | null): string;
};
function model(): Model {
  const start = PAGE.indexOf("// bot form model: start");
  const end = PAGE.indexOf("// bot form model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot form model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ TOOL_LABEL, botChanges, scopeSummary })`) as Model;
}
const m = model();
const local = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const BOT = { name: "Scout", description: "", instructions: "Be brief.", providerId: "p1", model: "m", color: null };

test("the panel names every tool the server has, in the server's order, and no other", () => {
  assert.deepEqual(Object.keys(local(m.TOOL_LABEL)), [...TOOLS]);
});

test("the Tools row opens a Tools page, and the New bot dialog has no tool controls", () => {
  assert.match(PAGE, /<button class="prow" type="button" data-open="tools">/);
  assert.match(PAGE, /<div class="pv" data-pv="tools" hidden>/);
  assert.match(PAGE, /const PANEL_PAGES = \{[^}]*tools: "Tools"/);
  const dialog = PAGE.slice(PAGE.indexOf('<dialog id="bot-dialog"'), PAGE.indexOf("</dialog>", PAGE.indexOf('<dialog id="bot-dialog"')));
  assert.doesNotMatch(dialog, /tool/i);
});

test("a bot with no scope and every switch on is no edit, and a copy keeps the scope", () => {
  assert.deepEqual(local(m.botChanges({ ...BOT, toolScope: null }, { ...BOT, toolScope: null })), {});
  assert.deepEqual(local(m.botChanges({ ...BOT, toolScope: null }, { ...BOT, toolScope: [...TOOLS] })), {}, "the form reads all switches on as no scope");
  assert.match(PAGE, /toolScope, skills \} = await \(await api\("\/api\/bots\/" \+ b\.id\)\)\.json\(\)/);
  assert.match(PAGE, /model, tools, toolScope, skills \};/);
});

test("switching one tool off sends the rest, and switching it back on sends no scope", () => {
  const rest = TOOLS.filter((t) => t !== "http_request");
  assert.deepEqual(local(m.botChanges({ ...BOT, toolScope: null }, { ...BOT, toolScope: rest })), { toolScope: rest, expectToolScope: null });
  assert.deepEqual(local(m.botChanges({ ...BOT, toolScope: rest }, { ...BOT, toolScope: [...TOOLS] })), { toolScope: null, expectToolScope: rest });
  assert.deepEqual(local(m.botChanges({ ...BOT, toolScope: rest }, { ...BOT, toolScope: [...rest].reverse() })), {}, "the order of the switches is no edit");
  assert.deepEqual(local(m.botChanges({ ...BOT, toolScope: rest }, { ...BOT, toolScope: [] })), { toolScope: [], expectToolScope: rest }, "all off is an empty list, not no scope");
});

test("an edit that does not touch the Tools page never sends a scope", () => {
  const { toolScope: _, ...fields } = BOT as Fields;
  assert.deepEqual(local(m.botChanges({ ...BOT, toolScope: ["ask_user"] }, { ...fields, name: "Renamed" })), { name: "Renamed" });
});

test("the Tools row says All, None, or how many are on", () => {
  assert.equal(m.scopeSummary(null), "All");
  assert.equal(m.scopeSummary([...TOOLS]), "All");
  assert.equal(m.scopeSummary([]), "None");
  assert.equal(m.scopeSummary(["ask_user", "memory"]), `2 of ${TOOLS.length}`);
});

test("what the panel sends is saved, comes back after a reload of the database, and the bot is built from it", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-panel-tools-"));
  try {
    const open = () => {
      const db = openDb(join(tmp, "app.db"));
      const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
      const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
      return { db, vault, bots, api: createSettingsApi({ vault, bots, providers: {} as never }) };
    };
    const first = open();
    const provider = first.vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-or-v1-test" });
    const bot = first.bots.create(LOCAL_OWNER, { name: "Scout", instructions: "x", selection: { providerId: provider.id, model: "m" }, tools: [] });
    const stored = first.api.getBot(LOCAL_OWNER, bot.id);
    const rest = TOOLS.filter((t) => t !== "http_request");
    const sent = m.botChanges(local(stored) as unknown as Fields, { ...BOT, ...local(stored), toolScope: rest } as Fields);
    assert.deepEqual(local(sent), { toolScope: rest, expectToolScope: null });
    await first.api.updateBot(LOCAL_OWNER, bot.id, sent);
    first.db.close();

    const again = open();
    assert.deepEqual(again.api.getBot(LOCAL_OWNER, bot.id).toolScope, rest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
