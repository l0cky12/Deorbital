import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createModelPrefs } from "../src/providers/model-prefs.ts";
import { defaultShown, isShown, withModel, type Prefs } from "../src/providers/visibility.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const BOB = "bob" as OwnerId;
const listed = { id: "a", listed: true };
const unlisted = { id: "b", listed: false };

let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), "deorbital-prefs-"))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup() {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const codex = vault.add(LOCAL_OWNER, { name: "codex", kind: "codex_cli" });
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  return { db, vault, codex, claude, prefs: createModelPrefs(db) };
}

test("with no saved choice a model shows when its provider lists it", () => {
  assert.equal(defaultShown(listed), true);
  assert.equal(defaultShown(unlisted), false);
  assert.equal(isShown(null, listed), true);
  assert.equal(isShown(null, unlisted), false);
});

test("a saved switch wins over the default in both directions, and Hide all turns off models added later", () => {
  const off: Prefs = { base: "default", over: { a: false, b: true } };
  assert.equal(isShown(off, listed), false);
  assert.equal(isShown(off, unlisted), true);
  assert.equal(isShown(off, { id: "later", listed: true }), true, "a model with no switch follows the default");

  const none: Prefs = { base: "none", over: { b: true } };
  assert.equal(isShown(none, listed), false);
  assert.equal(isShown(none, unlisted), true);
  assert.equal(isShown(none, { id: "later", listed: true }), false, "Hide all covers a model the provider adds later");
});

test("a switch always stores its own answer, except an off switch under Hide all, which is the base and stores nothing", () => {
  assert.deepEqual(withModel(null, "a", true), { base: "default", over: { a: true } }, "stored even when it equals the default");
  assert.deepEqual(withModel({ base: "default", over: { a: false } }, "a", true), { base: "default", over: { a: true } });
  assert.deepEqual(withModel({ base: "none", over: { a: true } }, "a", false), { base: "none", over: {} });
  assert.deepEqual(withModel({ base: "none", over: {} }, "a", true), { base: "none", over: { a: true } });
});

test("saved choices are kept per owner and provider, and Reset removes the row", () => {
  const { prefs, codex, claude } = setup();
  assert.equal(prefs.get(LOCAL_OWNER, codex.id), null);

  assert.deepEqual(prefs.setModel(LOCAL_OWNER, codex.id, "gpt-6.2-sol", false), { base: "default", over: { "gpt-6.2-sol": false } });
  assert.deepEqual(prefs.setModel(LOCAL_OWNER, codex.id, "gpt-5.5", false), { base: "default", over: { "gpt-6.2-sol": false, "gpt-5.5": false } }, "a second switch keeps the first");
  assert.equal(prefs.get(LOCAL_OWNER, claude.id), null, "another provider is untouched");
  assert.equal(prefs.get(BOB, codex.id), null, "another owner sees nothing");

  assert.deepEqual(prefs.hideAll(LOCAL_OWNER, codex.id), { base: "none", over: {} });
  assert.deepEqual(prefs.get(LOCAL_OWNER, codex.id), { base: "none", over: {} });

  assert.equal(prefs.reset(LOCAL_OWNER, codex.id), null);
  assert.equal(prefs.get(LOCAL_OWNER, codex.id), null);
});

test("removing a provider removes its saved choices", () => {
  const { db, vault, prefs, codex } = setup();
  prefs.setModel(LOCAL_OWNER, codex.id, "gpt-6.2-sol", false);
  assert.equal(vault.remove(LOCAL_OWNER, codex.id), true);
  assert.equal((db.prepare("SELECT count(*) AS n FROM provider_model_prefs").get() as { n: number }).n, 0);
});
