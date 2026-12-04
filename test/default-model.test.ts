import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault, type ProviderId } from "../src/vault/vault.ts";
import { buildDatabaseAt0025 } from "./fixtures/legacy-computer-db.ts";

const WEB = join(import.meta.dirname, "..", "src", "web");
const CHAT = readFileSync(join(WEB, "chat.html"), "utf8");
const SETTINGS = readFileSync(join(WEB, "settings.html"), "utf8");

let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), "deorbital-default-model-"))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

test("a database from before the default model upgrades with no default for any provider, and one can be saved after", () => {
  const path = join(tmp, "app.db");
  buildDatabaseAt0025(path);
  const db = openDb(path);
  try {
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    assert.equal(vault.states(LOCAL_OWNER).get("p1")?.defaultModel, null);
    assert.equal(vault.setDefaultModel(LOCAL_OWNER, "p1" as ProviderId, "sonnet"), true);
    assert.equal(vault.states(LOCAL_OWNER).get("p1")?.defaultModel, "sonnet");
    assert.equal(vault.setDefaultModel(LOCAL_OWNER, "nope" as ProviderId, "sonnet"), false);
  } finally {
    db.close();
  }
});

type Provider = { id: string; name: string; kind: string; enabled: boolean; isDefault: boolean; defaultModel: string | null };
type ModelRow = { id: string; name: string };
const P = (id: string, over: Partial<Provider> = {}): Provider => ({ id, name: id.toUpperCase(), kind: "openrouter", enabled: true, isDefault: false, defaultModel: null, ...over });
const flush = () => new Promise((r) => setImmediate(r));
const slice = (page: string, head: string) => page.slice(page.indexOf(head), page.indexOf("\n}\n", page.indexOf(head)) + 3);

function fakeSelect() {
  return {
    options: [] as { text: string; value: string }[], _value: "", disabled: false,
    replaceChildren(...o: { text: string; value: string }[]) { this.options = o; this._value = o[0]?.value ?? ""; },
    get value() { return this._value; },
    set value(v: string) { this._value = this.options.some((o) => o.value === v) ? v : ""; },
  };
}
class Option {
  text: string; value: string;
  constructor(text: string, value: string) { this.text = text; this.value = value; }
}

/** The new-bot dialog's opening and model loading, run as the page has them. */
function dialog(providers: Provider[]) {
  const els: Record<string, any> = {};
  const fake = (id: string) => (els[id] ??= { textContent: "", value: "", children: [] as unknown[], disabled: false, hidden: false, className: "", scrollTop: 0, reset() {}, setAttribute() {}, showModal() {}, focus() {}, replaceChildren(...c: unknown[]) { this.children = c; } });
  const form = { name: fake("bot-name"), provider: fakeSelect(), model: fake("bot-model"), models: { replaceChildren() {} }, hint: fake("bot-model-hint"), status: fake("bot-form-status"), asked: 0 };
  const ctx = {
    botFormOpening: 0, newestBots: [], newPick: null, newPicker: { say() {}, reset() {} }, PROVIDER_LABEL: { openrouter: "OpenRouter" }, dialogForm: form, $: fake, Option,
    el: (tag: string, props: Record<string, string>) => ({ tag, ...props }),
    api: async (path: string) => ({ json: async () => (path === "/api/providers" ? providers : ([] as ModelRow[])) }),
    readBots: () => Promise.resolve([]), placeNewFace() {},
  };
  const code = [
    "const providerOption = (p) => new Option(p.name + \" (\" + (PROVIDER_LABEL[p.kind] || p.kind) + \")\", p.id);",
    slice(CHAT, "function setStatus"), slice(CHAT, "async function loadBotModels"), slice(CHAT, "function fillForm"), slice(CHAT, "async function openBotForm"),
    "({ openBotForm, loadBotModels })",
  ].join("\n");
  const api = runInNewContext(code, ctx) as { openBotForm(): Promise<void>; loadBotModels(f: typeof form, prefill?: boolean): Promise<void> };
  return { ...api, form };
}

test("the new-bot dialog opens with the starting provider's default model filled in", async () => {
  const d = dialog([P("a", { defaultModel: "m/a" }), P("b", { isDefault: true, defaultModel: "m/b" })]);
  await d.openBotForm();
  await flush();
  assert.equal(d.form.provider.value, "b");
  assert.equal(d.form.model.value, "m/b");
});

test("changing the provider in the dialog fills that provider's default, and empties the field when it has none", async () => {
  const d = dialog([P("a", { isDefault: true, defaultModel: "m/a" }), P("b", { defaultModel: "m/b" }), P("c")]);
  await d.openBotForm();
  assert.equal(d.form.model.value, "m/a");
  d.form.provider.value = "b";
  await d.loadBotModels(d.form, true);
  assert.equal(d.form.model.value, "m/b");
  d.form.provider.value = "c";
  await d.loadBotModels(d.form, true);
  assert.equal(d.form.model.value, "", "c has no default, and b's model means nothing to it");
});

test("a default that is hidden in Settings still prefills, and a provider with no default opens empty", async () => {
  const hidden = dialog([P("a", { isDefault: true, defaultModel: "m/hidden-in-settings" })]);
  await hidden.openBotForm();
  assert.equal(hidden.form.model.value, "m/hidden-in-settings");
  const none = dialog([P("a", { isDefault: true })]);
  await none.openBotForm();
  assert.equal(none.form.model.value, "");
});

test("only the new-bot dialog prefills: the panel's model field is left as the bot has it", async () => {
  const d = dialog([P("a", { isDefault: true, defaultModel: "m/a" })]);
  await d.openBotForm();
  d.form.model.value = "kept/by-panel";
  await d.loadBotModels(d.form);
  assert.equal(d.form.model.value, "kept/by-panel");
  assert.match(CHAT, /loadBotModels\(f, f === dialogForm\)/, "the panel's change handler does not ask for a prefill");
});

/** Fallback's model list as settings.html loads it, with `state` and the models the server returns. */
function fallback(state: { providers: Provider[]; fallback: { providerId: string; model: string } | null }, models: ModelRow[]) {
  const model = fakeSelect();
  const els: Record<string, any> = { "fallback-model": model };
  const fake = (id: string) => (els[id] ??= { hidden: true, textContent: "", disabled: false });
  const ctx = {
    $: fake, Option, state, fallbackModelsRequest: 0, fallbackModelsFor: null as string | null,
    say() {}, syncFallbackSave() {},
    api: async () => ({ json: async () => models }),
  };
  const load = runInNewContext(`${slice(SETTINGS, "async function loadFallbackModels")}\nloadFallbackModels`, ctx) as (id: string) => Promise<void>;
  return { load, model };
}
const LIST: ModelRow[] = [{ id: "m/one", name: "One" }, { id: "m/two", name: "Two" }, { id: "m/three", name: "Three" }];

test("Fallback starts a new pick on the provider's default, and falls back to the first model with no default or one that is not listed", async () => {
  const withDefault = fallback({ providers: [P("a", { defaultModel: "m/two" })], fallback: null }, LIST);
  await withDefault.load("a");
  assert.equal(withDefault.model.value, "m/two");
  assert.deepEqual(withDefault.model.options.map((o) => o.value), ["m/one", "m/two", "m/three"], "the same list as before");

  const none = fallback({ providers: [P("a")], fallback: null }, LIST);
  await none.load("a");
  assert.equal(none.model.value, "m/one");

  const hidden = fallback({ providers: [P("a", { defaultModel: "m/hidden" })], fallback: null }, LIST);
  await hidden.load("a");
  assert.equal(hidden.model.value, "m/one", "a default the list does not show is not offered");
});

test("a fallback already saved for the provider is shown as saved, not replaced by the default, and another provider's default still applies", async () => {
  const state = { providers: [P("a", { defaultModel: "m/two" }), P("b", { defaultModel: "m/three" })], fallback: { providerId: "a", model: "m/one" } };
  const saved = fallback(state, LIST);
  await saved.load("a");
  assert.equal(saved.model.value, "m/one");
  await saved.load("b");
  assert.equal(saved.model.value, "m/three", "b has no saved fallback, so it starts on its default");
});
