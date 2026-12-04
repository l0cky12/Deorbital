import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import { BOT_COLORS, InvalidBot, createBots } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createTransfer, type ExportFile } from "../src/transfer/transfer.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { HttpError } from "../src/web/http.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");
const CSS = readFileSync(join(import.meta.dirname, "..", "src", "web", "app.css"), "utf8");

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-bot-color-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function install(name: string) {
  const db = openDb(join(tmp, `${name}.db`));
  const vault = createVault(db, loadMasterKey(join(tmp, `${name}.key`)));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, name, "workspaces") });
  const providers = createProviders(db, vault);
  const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const unused = (): never => {
    throw new Error("not used by this test");
  };
  const settings = createSettingsApi({ vault, bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } });
  const transfer = createTransfer({ db, vault, bots, providers });
  const input = (over = {}) => ({ name: "Helper", instructions: "", selection: { providerId: provider.id, model: "sonnet" }, tools: [] as const, ...over });
  return { db, vault, bots, settings, transfer, provider, input };
}

test("the colors a bot can have are the eight bot identity tokens of app.css, in order", () => {
  assert.deepEqual([...BOT_COLORS], ["red", "orange", "yellow", "green", "teal", "blue", "violet", "pink"]);
});

test("a bot starts with no color, keeps a color it is given, and None puts it back", () => {
  const { bots, input, db } = install("a");
  try {
    const bot = bots.create(LOCAL_OWNER, input());
    assert.equal(bot.color, null);
    assert.equal(bots.update(LOCAL_OWNER, bot.id, { color: "violet" })!.color, "violet");
    assert.equal(bots.get(LOCAL_OWNER, bot.id)!.color, "violet", "it is stored, not just returned");
    assert.equal(bots.update(LOCAL_OWNER, bot.id, { name: "Renamed" })!.color, "violet", "an edit that leaves it out keeps it");
    assert.equal(bots.update(LOCAL_OWNER, bot.id, { color: "pink" })!.color, "pink");
    assert.equal(bots.update(LOCAL_OWNER, bot.id, { color: null })!.color, null);
    assert.equal(bots.get(LOCAL_OWNER, bot.id)!.color, null);
    assert.equal(bots.create(LOCAL_OWNER, input({ name: "Teal one", color: "teal" })).color, "teal", "a bot can be created with one too");
  } finally {
    db.close();
  }
});

test("the server stores only the allowed values: anything else is refused and the bot is unchanged", () => {
  const { bots, input, db } = install("a");
  try {
    const bot = bots.create(LOCAL_OWNER, input({ color: "blue" }));
    for (const bad of ["magenta", "", "RED", "#e5484d", " red", "bot-1"]) {
      assert.throws(() => bots.update(LOCAL_OWNER, bot.id, { color: bad as never }), InvalidBot, `refuses ${JSON.stringify(bad)}`);
      assert.throws(() => bots.create(LOCAL_OWNER, input({ name: "Other", color: bad as never })), InvalidBot);
    }
    assert.equal(bots.get(LOCAL_OWNER, bot.id)!.color, "blue");
    assert.equal(bots.list(LOCAL_OWNER).length, 1, "a refused create leaves no bot");
  } finally {
    db.close();
  }
});

test("the database refuses a value outside the list even if the code did not", () => {
  const { bots, input, db } = install("a");
  try {
    const bot = bots.create(LOCAL_OWNER, input());
    assert.throws(() => db.prepare("UPDATE bots SET color = ? WHERE id = ?").run("magenta", bot.id));
    db.prepare("UPDATE bots SET color = ? WHERE id = ?").run("red", bot.id);
    assert.equal(bots.get(LOCAL_OWNER, bot.id)!.color, "red");
  } finally {
    db.close();
  }
});

test("the settings API sets, shows and clears the color, and answers 400 to a bad one", async () => {
  const { settings, provider, db } = install("a");
  try {
    const body = { name: "Helper", instructions: "", providerId: provider.id, model: "sonnet", tools: [] };
    const made = await settings.createBot(LOCAL_OWNER, body);
    assert.equal(made.color, null);
    assert.equal((await settings.updateBot(LOCAL_OWNER, made.id, { color: "green" })).color, "green");
    assert.equal(settings.getBot(LOCAL_OWNER, made.id).color, "green");
    assert.equal((await settings.updateBot(LOCAL_OWNER, made.id, { color: null })).color, null);
    for (const bad of ["magenta", 3, true, ["red"], {}]) {
      await assert.rejects(settings.updateBot(LOCAL_OWNER, made.id, { color: bad }), (e) => e instanceof HttpError && e.status === 400, `refuses ${JSON.stringify(bad)}`);
      await assert.rejects(settings.createBot(LOCAL_OWNER, { ...body, name: "Other", color: bad }), (e) => e instanceof HttpError && e.status === 400);
    }
    assert.equal(settings.getBot(LOCAL_OWNER, made.id).color, null);
  } finally {
    db.close();
  }
});

test("the color goes out in an export and comes back in on import, and a color this version does not know is dropped", () => {
  const a = install("a");
  const b = install("b");
  try {
    a.bots.create(LOCAL_OWNER, a.input({ name: "Red one", color: "red" }));
    a.bots.create(LOCAL_OWNER, a.input({ name: "Plain" }));
    const file = JSON.parse(JSON.stringify(a.transfer.export(LOCAL_OWNER))) as ExportFile;
    assert.deepEqual(file.bots.map((x) => [x.name, x.color]), [["Plain", null], ["Red one", "red"]]);
    assert.equal(file.version, 1, "an optional field does not bump the format version");

    b.transfer.import(LOCAL_OWNER, file);
    assert.deepEqual(b.bots.list(LOCAL_OWNER).map((x) => [x.name, x.color]).sort(), [["Plain", null], ["Red one", "red"]]);

    const c = install("c");
    const odd = JSON.parse(JSON.stringify(file)) as ExportFile;
    (odd.bots[1] as { color: unknown }).color = "chartreuse";
    const old = JSON.parse(JSON.stringify(file)) as { bots: Record<string, unknown>[] };
    delete old.bots[1]!.color;
    const report = c.transfer.import(LOCAL_OWNER, odd);
    assert.deepEqual(report.skipped, [], "the bot still imports");
    assert.equal(c.bots.list(LOCAL_OWNER).find((x) => x.name === "Red one")!.color, null);
    const d = install("d");
    d.transfer.import(LOCAL_OWNER, old);
    assert.equal(d.bots.list(LOCAL_OWNER).length, 2, "an export from before colors still imports");
    c.db.close();
    d.db.close();
  } finally {
    a.db.close();
    b.db.close();
  }
});

type Fields = { name: string; instructions: string; providerId: string; model: string; color: string | null };
type Model = {
  BOT_COLORS: string[];
  avatarToken(color: string | null | undefined, n: number): string;
  botChanges(stored: Fields, fields: Fields): Record<string, unknown>;
};
function model(): Model {
  const form = PAGE.slice(PAGE.indexOf("// bot form model: start"), PAGE.indexOf("// bot form model: end"));
  const colors = PAGE.slice(PAGE.indexOf("// bot color model: start"), PAGE.indexOf("// bot color model: end"));
  assert.ok(form.length > 0 && colors.length > 0, "the page marks its bot form model and its bot color model");
  return runInNewContext(`${colors}\n${form}\n({ BOT_COLORS, avatarToken, botChanges })`) as Model;
}
const FIELDS: Fields = { name: "Helper", instructions: "", providerId: "p1", model: "sonnet", color: null };
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

test("the page offers the same colors as the server, each one a bot identity token of app.css", () => {
  const m = model();
  assert.deepEqual([...m.BOT_COLORS], [...BOT_COLORS]);
  for (let i = 1; i <= BOT_COLORS.length; i++) assert.match(CSS, new RegExp(`--bot-${i}:\\s*#[0-9a-f]{6}`), `--bot-${i} exists`);
});

test("a chosen color decides the avatar's token, and None leaves the one dealt by the bot's place in the list", () => {
  const m = model();
  assert.equal(m.avatarToken("red", 4), "--bot-1");
  assert.equal(m.avatarToken("violet", 0), "--bot-7");
  assert.equal(m.avatarToken("pink", 9), "--bot-8");
  assert.equal(m.avatarToken(null, 0), "--bot-1");
  assert.equal(m.avatarToken(null, 1), "--bot-4");
  assert.equal(m.avatarToken(undefined, 2), "--bot-7");
  assert.equal(m.avatarToken("chartreuse", 1), "--bot-4", "a value this page does not know falls back to the dealt color");
});

test("picking a color or None is an edit the panel sends, and an untouched color is not sent", () => {
  const m = model();
  assert.deepEqual(plain(m.botChanges(FIELDS, FIELDS)), {});
  assert.deepEqual(plain(m.botChanges(FIELDS, { ...FIELDS, color: "blue" })), { color: "blue" });
  assert.deepEqual(plain(m.botChanges({ ...FIELDS, color: "blue" }, { ...FIELDS, color: null })), { color: null });
  assert.deepEqual(plain(m.botChanges({ ...FIELDS, color: "blue" }, { ...FIELDS, color: "blue", name: "New" })), { name: "New" });
});

for (const [where, open, close, id] of [
  ["bot panel", '<aside id="bot-panel"', "</aside>", "panel-color"],
  ["new-bot dialog", '<dialog id="bot-dialog"', "</dialog>", "bot-color"],
] as const) {
  test(`the ${where} has one color group: None first and checked, then the eight colors, as radio buttons the keyboard can use`, () => {
    const part = PAGE.slice(PAGE.indexOf(open), PAGE.indexOf(close, PAGE.indexOf(open)));
    const group = part.match(new RegExp(`<fieldset\\b[^>]*\\bid="${id}"[^>]*>`))?.[0];
    assert.ok(group, `the ${where} has a color group`);
    assert.match(group, /role="radiogroup"/);
    const radios = [...part.matchAll(new RegExp(`<input\\b[^>]*\\bname="${id}"[^>]*>`, "g"))].map((x) => x[0]);
    assert.deepEqual(radios.map((r) => r.match(/\bvalue="([^"]*)"/)?.[1]), ["", ...BOT_COLORS]);
    assert.ok(radios.every((r) => /type="radio"/.test(r)));
    assert.match(radios[0]!, /\schecked\b/, "None is the starting pick");
  });
}

test("on the light theme picked in Appearance or by the device, each color chip has an edge that reaches 3:1; dark needs none", () => {
  assert.match(PAGE, /:where\(:root:not\(\[data-theme="dark"\]\)\) \.swatch:not\(\.none\) \.chip \{[^}]*--edge: color-mix\(in srgb, var\(--c\) 60%, var\(--text\)\);[^}]*box-shadow: inset 0 0 0 1px var\(--edge\)/);
  assert.doesNotMatch(PAGE, /prefers-color-scheme[^\n]*\.swatch/, "the edge follows data-theme, which Settings > Appearance sets, not the device alone");
});

test("in forced colors every color chip has a CanvasText edge, so a pale color shows on any palette", () => {
  assert.match(PAGE, /@media \(forced-colors: active\) \{[^\n]*\.swatch:not\(\.none\) \.chip \{ box-shadow: inset 0 0 0 1px CanvasText; \}/);
});

test("no swatch rule outside forced colors sets an outline on a chip, so the forced-colors outline always marks the pick", () => {
  const css = PAGE.slice(PAGE.indexOf("<style>"), PAGE.indexOf("</style>")).replace(/@media \(forced-colors: active\) \{[^\n]*\}\s*\}/g, "");
  const chipRules = [...css.matchAll(/([^{}\n]*\.swatch[^{}\n]*\.chip[^{}\n]*)\{([^}]*)\}/g)];
  assert.ok(chipRules.length > 0, "there are chip rules to check");
  for (const [, selector, body] of chipRules) assert.doesNotMatch(body!, /outline/, `${selector!.trim()} sets an outline`);
});

test("the chat header keeps the bot's mark on a phone too, so its color shows there", () => {
  assert.doesNotMatch(PAGE, /\.head-avatar\s*\{\s*display:\s*none/);
});
