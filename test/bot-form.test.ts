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

type Model = { botBody(fields: { name: string; instructions: string; providerId: string; model: string }): Record<string, unknown> };
/** The bot form's model, run as the page has it: the block between its markers, with no DOM. */
function model(): Model {
  const start = PAGE.indexOf("// bot form model: start");
  const end = PAGE.indexOf("// bot form model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot form model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ botBody })`) as Model;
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
