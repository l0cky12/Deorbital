import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.ts";
import { openDb } from "../src/db/open.ts";
import { DatabaseSync } from "node:sqlite";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { loadMasterKey, seal } from "../src/vault/crypto.ts";
import { PROVIDER_KINDS, ProviderIsDefault, createVault, type NewProvider, type ProviderId } from "../src/vault/vault.ts";

const API_KEY = "sk-or-v1-PLAINTEXT-MARKER-0123456789abcdef";
const BOB = "bob" as OwnerId;

let tmp: string;
let dbPath: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-vault-"));
  dbPath = join(tmp, "app.db");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup() {
  const db = openDb(dbPath);
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const key = loadMasterKey(join(tmp, "vault.key"));
  return { db, key, vault: createVault(db, key) };
}

const openrouter = (name = "main"): NewProvider => ({ name, kind: "openrouter", apiKey: API_KEY });

test("the API key never appears in the database file, and only useSecret returns it", () => {
  const { db, vault } = setup();
  const provider = vault.add(LOCAL_OWNER, openrouter());

  assert.equal(vault.useSecret(LOCAL_OWNER, provider.id, (s) => s), API_KEY);
  assert.ok(!JSON.stringify(vault.list(LOCAL_OWNER)).includes(API_KEY));
  assert.ok(!JSON.stringify(provider).includes(API_KEY));

  db.close(); // checkpoints the WAL into app.db
  for (const file of [dbPath, `${dbPath}-wal`].filter(existsSync)) {
    assert.ok(!readFileSync(file).includes(API_KEY), `${file} contains the plaintext key`);
  }
});

test("secrets survive a restart with the same key file and fail with a different one", () => {
  const { db, vault } = setup();
  const { id } = vault.add(LOCAL_OWNER, openrouter());
  db.close();

  const db2 = openDb(dbPath);
  const sameKey = createVault(db2, loadMasterKey(join(tmp, "vault.key")));
  assert.equal(sameKey.useSecret(LOCAL_OWNER, id, (s) => s), API_KEY);

  const otherKey = createVault(db2, loadMasterKey(join(tmp, "other.key")));
  assert.throws(() => otherKey.useSecret(LOCAL_OWNER, id, (s) => s));
});

test("one owner cannot list, use, or remove another owner's provider", () => {
  const { vault } = setup();
  const mine = vault.add(LOCAL_OWNER, openrouter());

  assert.deepEqual(vault.list(BOB), []);
  assert.throws(() => vault.useSecret(BOB, mine.id, (s) => s), /no provider/);
  assert.equal(vault.remove(BOB, mine.id), false);
  assert.equal(vault.list(LOCAL_OWNER).length, 1);

  vault.add(BOB, openrouter()); // the same name is fine for a different owner
  assert.equal(vault.list(BOB).length, 1);
});

test("a sealed secret copied onto another row will not decrypt", () => {
  const { db, vault } = setup();
  const a = vault.add(LOCAL_OWNER, openrouter("a"));
  const b = vault.add(LOCAL_OWNER, { name: "b", kind: "openrouter", apiKey: "sk-other" });
  const secretOfA = db.prepare("SELECT secret FROM providers WHERE id = ?").get(a.id)!.secret;
  db.prepare("UPDATE providers SET secret = ? WHERE id = ?").run(secretOfA as Uint8Array, b.id);

  assert.throws(() => vault.useSecret(LOCAL_OWNER, b.id, (s) => s));
});

test("CLI providers store no secret and useSecret says so", () => {
  const { vault } = setup();
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  assert.throws(() => vault.useSecret(LOCAL_OWNER, claude.id, (s) => s), /no stored secret/);
  for (const kind of PROVIDER_KINDS) {
    const input: NewProvider = kind === "openrouter" ? openrouter(kind) : kind === "acp" ? { name: kind, kind, acp: { command: "agent", args: [], keyEnv: null } } : { name: kind, kind };
    assert.equal(vault.add(BOB, input).kind, kind);
  }
});

test("the database refuses illegal provider rows even without the vault", () => {
  const { db } = setup();
  const insert = (id: string, name: string, kind: string, secret: Uint8Array | null) =>
    db.prepare("INSERT INTO providers (id, owner_id, name, kind, secret) VALUES (?, 'local', ?, ?, ?)").run(id, name, kind, secret);

  insert("1", "keyless", "openrouter", null);
  insert("2", "keyed", "claude_cli", new Uint8Array([1]));
  assert.throws(() => db.prepare("UPDATE providers SET key_hint = 'abcd' WHERE id = '1'").run(), /CHECK/);
  assert.throws(() => db.prepare("UPDATE providers SET key_hint = 'abcde' WHERE id = '2'").run(), /CHECK/);
  assert.throws(() => insert("3", "x", "carrier_pigeon", null), /CHECK/);
  assert.throws(() => insert("4", "", "claude_cli", null), /CHECK/);
  insert("5", "dup", "claude_cli", null);
  assert.throws(() => insert("6", "dup", "claude_cli", null), /UNIQUE/);
});

test("a key can be added, replaced and removed for every kind, and the provider stays", () => {
  const { db, vault } = setup();
  const openRouter = vault.add(LOCAL_OWNER, openrouter());
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const codex = vault.add(LOCAL_OWNER, { name: "codex", kind: "codex_cli" });
  assert.deepEqual([...vault.keys(LOCAL_OWNER)], [[openRouter.id, { last4: "cdef" }]]);

  const CLAUDE_KEY = "sk-ant-api03-PLAINTEXT-MARKER-wxyz";
  assert.equal(vault.setSecret(LOCAL_OWNER, claude.id, CLAUDE_KEY), true);
  assert.equal(vault.useSecret(LOCAL_OWNER, claude.id, (s) => s), CLAUDE_KEY);
  assert.deepEqual(vault.keys(LOCAL_OWNER).get(claude.id), { last4: "wxyz" });

  const REPLACED = "sk-or-v1-REPLACEMENT-MARKER-0000abcd";
  assert.equal(vault.setSecret(LOCAL_OWNER, openRouter.id, REPLACED), true);
  assert.equal(vault.useSecret(LOCAL_OWNER, openRouter.id, (s) => s), REPLACED);
  assert.deepEqual(vault.keys(LOCAL_OWNER).get(openRouter.id), { last4: "abcd" });

  assert.equal(vault.clearSecret(LOCAL_OWNER, openRouter.id), true);
  assert.equal(vault.clearSecret(LOCAL_OWNER, codex.id), true);
  assert.throws(() => vault.useSecret(LOCAL_OWNER, openRouter.id, (s) => s), /no stored secret/);
  assert.deepEqual([...vault.keys(LOCAL_OWNER).keys()], [claude.id]);
  assert.deepEqual(vault.list(LOCAL_OWNER).map((p) => p.id).sort(), [openRouter.id, claude.id, codex.id].sort());

  db.close();
  for (const file of [dbPath, `${dbPath}-wal`].filter(existsSync)) {
    const bytes = readFileSync(file);
    for (const marker of [API_KEY, CLAUDE_KEY, REPLACED]) assert.ok(!bytes.includes(marker), `${file} contains a plaintext key`);
  }
});

test("a short key keeps no hint, and an empty key is refused", () => {
  const { vault } = setup();
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  assert.equal(vault.setSecret(LOCAL_OWNER, claude.id, "short-key"), true);
  assert.deepEqual(vault.keys(LOCAL_OWNER).get(claude.id), { last4: null });
  assert.throws(() => vault.setSecret(LOCAL_OWNER, claude.id, "  "), /cannot be empty/);
  assert.equal(vault.useSecret(LOCAL_OWNER, claude.id, (s) => s), "short-key");
});

test("one owner cannot set, clear or see another owner's key", () => {
  const { vault } = setup();
  const mine = vault.add(LOCAL_OWNER, openrouter());

  assert.equal(vault.setSecret(BOB, mine.id, "sk-or-v1-bobs-attempt-000000"), false);
  assert.equal(vault.clearSecret(BOB, mine.id), false);
  assert.equal(vault.keys(BOB).size, 0);
  assert.equal(vault.useSecret(LOCAL_OWNER, mine.id, (s) => s), API_KEY);
});

test("empty names and keys are rejected before anything is stored", () => {
  const { vault } = setup();
  assert.throws(() => vault.add(LOCAL_OWNER, { name: "  ", kind: "claude_cli" }), /name is required/);
  assert.throws(() => vault.add(LOCAL_OWNER, { name: "x", kind: "openrouter", apiKey: "" }), /API key/);
  assert.deepEqual(vault.list(LOCAL_OWNER), []);
});

test("the master key file is created private, reused, and validated", () => {
  const path = join(tmp, "vault.key");
  const first = loadMasterKey(path);
  assert.equal(first.length, 32);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(loadMasterKey(path), first);

  writeFileSync(path, "too short");
  assert.throws(() => loadMasterKey(path), /exactly 32 bytes/);
});

test("a child table can pin provider and owner together, so a bot cannot borrow another owner's provider", () => {
  const { db, vault } = setup();
  // Stand-in for the bots table that #6 will add.
  db.exec(`CREATE TABLE bot_fixture (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id),
    provider_id TEXT NOT NULL,
    FOREIGN KEY (provider_id, owner_id) REFERENCES providers (id, owner_id)
  )`);
  const mine = vault.add(LOCAL_OWNER, openrouter());
  const insert = db.prepare("INSERT INTO bot_fixture (id, owner_id, provider_id) VALUES (?, ?, ?)");

  insert.run("b1", LOCAL_OWNER, mine.id);
  assert.throws(() => insert.run("b2", BOB, mine.id), /FOREIGN KEY/);
  assert.throws(() => vault.remove(LOCAL_OWNER, mine.id), /FOREIGN KEY/);
});

test("a database shipped at 0001 gains the providers table on next open and keeps its owner", () => {
  const onlyFirst = join(tmp, "first-only");
  mkdirSync(onlyFirst);
  copyFileSync(join(MIGRATIONS_DIR, "0001_users.sql"), join(onlyFirst, "0001_users.sql"));
  const old = new DatabaseSync(dbPath);
  old.exec("PRAGMA foreign_keys = ON");
  assert.deepEqual(migrate(old, onlyFirst), ["0001_users.sql"]);
  old.close();

  const db = openDb(dbPath);
  assert.deepEqual(db.prepare("SELECT id FROM users").all().map((u) => u.id), [LOCAL_OWNER]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM providers").get()?.n, 0);
  assert.deepEqual(
    db.prepare("SELECT name FROM schema_migrations ORDER BY name").all().map((m) => m.name),
    readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort(),
  );
});

// ---- on and off, and the provider new bots start on (#179) ------------------------------------------------------

const claude = (name: string): NewProvider => ({ name, kind: "claude_cli" });

test("the first provider an owner adds is their default, later ones are not, and every provider starts on", () => {
  const { vault } = setup();
  const a = vault.add(LOCAL_OWNER, claude("a"));
  const b = vault.add(LOCAL_OWNER, claude("b"));
  const others = vault.add(BOB, claude("a"));

  assert.deepEqual([...vault.states(LOCAL_OWNER)], [[a.id, { enabled: true, isDefault: true, defaultModel: null }], [b.id, { enabled: true, isDefault: false, defaultModel: null }]]);
  assert.deepEqual([...vault.states(BOB)], [[others.id, { enabled: true, isDefault: true, defaultModel: null }]], "each owner has their own default");
});

test("making another provider the default turns it on and moves the default in one write, and the default cannot be turned off", () => {
  const { vault } = setup();
  const a = vault.add(LOCAL_OWNER, claude("a"));
  const b = vault.add(LOCAL_OWNER, claude("b"));
  assert.equal(vault.setEnabled(LOCAL_OWNER, b.id, false), true);
  assert.equal(vault.states(LOCAL_OWNER).get(b.id)?.enabled, false);

  assert.throws(() => vault.setEnabled(LOCAL_OWNER, a.id, false), ProviderIsDefault);
  assert.equal(vault.states(LOCAL_OWNER).get(a.id)?.enabled, true, "the refused change left it on");

  assert.equal(vault.setDefault(LOCAL_OWNER, b.id), true);
  assert.deepEqual([...vault.states(LOCAL_OWNER)], [[a.id, { enabled: true, isDefault: false, defaultModel: null }], [b.id, { enabled: true, isDefault: true, defaultModel: null }]]);
  assert.equal(vault.setEnabled(LOCAL_OWNER, a.id, false), true, "the old default is an ordinary provider now");
});

test("one owner cannot turn another's provider on or off, or make it their default", () => {
  const { vault, db } = setup();
  const mine = vault.add(LOCAL_OWNER, claude("mine"));
  const spare = vault.add(LOCAL_OWNER, claude("spare"));
  const bobs = vault.add(BOB, claude("bobs"));

  assert.equal(vault.setEnabled(BOB, spare.id, false), false);
  assert.equal(vault.setDefault(BOB, mine.id), false);
  assert.equal(vault.states(LOCAL_OWNER).get(spare.id)?.enabled, true);
  assert.equal(vault.states(BOB).get(bobs.id)?.isDefault, true);
  assert.throws(() => db.prepare("UPDATE provider_defaults SET provider_id = ? WHERE owner_id = 'bob'").run(mine.id), /FOREIGN KEY/, "the database also refuses a default that is another owner's");
});

test("removing the default moves it to the oldest provider left, which is turned on", () => {
  const { vault } = setup();
  const a = vault.add(LOCAL_OWNER, claude("a"));
  const b = vault.add(LOCAL_OWNER, claude("b"));
  const c = vault.add(LOCAL_OWNER, claude("c"));
  vault.setEnabled(LOCAL_OWNER, b.id, false);

  assert.equal(vault.remove(LOCAL_OWNER, a.id), true);
  assert.deepEqual([...vault.states(LOCAL_OWNER)], [[b.id, { enabled: true, isDefault: true, defaultModel: null }], [c.id, { enabled: true, isDefault: false, defaultModel: null }]]);

  assert.equal(vault.remove(LOCAL_OWNER, c.id), true, "removing a provider that is not the default keeps the default");
  assert.equal(vault.states(LOCAL_OWNER).get(b.id)?.isDefault, true);
  assert.equal(vault.remove(LOCAL_OWNER, b.id), true);
  assert.deepEqual([...vault.states(LOCAL_OWNER)], [], "no provider, no default");
  assert.equal(vault.add(LOCAL_OWNER, claude("again")).name, "again");
  assert.equal([...vault.states(LOCAL_OWNER).values()][0]?.isDefault, true, "the next one added is the default");
});

test("a database from before on and off keeps every provider on and makes each owner's oldest the default", () => {
  const before = join(tmp, "before-0024");
  mkdirSync(before);
  for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f < "0024_provider_enabled_default")) copyFileSync(join(MIGRATIONS_DIR, f), join(before, f));
  const old = new DatabaseSync(dbPath);
  old.exec("PRAGMA foreign_keys = ON");
  migrate(old, before);
  old.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const insert = (id: string, owner: string, name: string, createdAt: string) =>
    old.prepare("INSERT INTO providers (id, owner_id, name, kind, created_at) VALUES (?, ?, ?, 'claude_cli', ?)").run(id, owner, name, createdAt);
  insert("p-new", LOCAL_OWNER, "newer", "2026-02-01T00:00:00.000Z");
  insert("p-old", LOCAL_OWNER, "older", "2026-01-01T00:00:00.000Z");
  insert("p-bob", BOB, "zzz", "2026-03-01T00:00:00.000Z");
  old.close();

  const db = openDb(dbPath);
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  assert.deepEqual([...vault.states(LOCAL_OWNER)].sort(), [["p-new", { enabled: true, isDefault: false, defaultModel: null }], ["p-old", { enabled: true, isDefault: true, defaultModel: null }]]);
  assert.deepEqual([...vault.states(BOB)], [["p-bob", { enabled: true, isDefault: true, defaultModel: null }]]);
});

test("a default model is kept per owner and provider, replaced on a second save, cleared with null, and removed with its provider", () => {
  const { db, vault } = setup();
  const a = vault.add(LOCAL_OWNER, { name: "a", kind: "claude_cli" });
  const b = vault.add(LOCAL_OWNER, { name: "b", kind: "codex_cli" });
  const models = (owner = LOCAL_OWNER) => [...vault.states(owner)].map(([id, s]) => [id, s.defaultModel]);
  assert.deepEqual(models(), [[a.id, null], [b.id, null]]);
  assert.equal(vault.setDefaultModel(LOCAL_OWNER, a.id, "sonnet"), true);
  assert.equal(vault.setDefaultModel(LOCAL_OWNER, a.id, "opus"), true);
  assert.deepEqual(models(), [[a.id, "opus"], [b.id, null]]);
  assert.equal(vault.setDefaultModel(LOCAL_OWNER, a.id, null), true);
  assert.deepEqual(models(), [[a.id, null], [b.id, null]]);
  vault.setDefaultModel(LOCAL_OWNER, b.id, "gpt-5");
  assert.equal(vault.setDefaultModel(BOB, b.id, "stolen"), false, "another owner cannot set it");
  assert.deepEqual(models(), [[a.id, null], [b.id, "gpt-5"]]);
  vault.remove(LOCAL_OWNER, b.id);
  assert.equal((db.prepare("SELECT count(*) AS n FROM provider_default_models").get() as { n: number }).n, 0);
});

test("the key migration keeps every provider, its key, and the rows that point at it", () => {
  const before = join(tmp, "before-0029");
  mkdirSync(before);
  for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f < "0029")) copyFileSync(join(MIGRATIONS_DIR, f), join(before, f));
  const old = new DatabaseSync(dbPath);
  old.exec("PRAGMA foreign_keys = ON");
  migrate(old, before);
  const key = loadMasterKey(join(tmp, "vault.key"));
  const insert = old.prepare("INSERT INTO providers (id, owner_id, name, kind, secret, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  insert.run("p-or", LOCAL_OWNER, "main", "openrouter", seal(key, `${LOCAL_OWNER}:p-or`, API_KEY), "2026-01-01T00:00:00.000Z");
  insert.run("p-cl", LOCAL_OWNER, "claude", "claude_cli", null, "2026-01-02T00:00:00.000Z");
  old.prepare("INSERT INTO provider_defaults (owner_id, provider_id) VALUES (?, 'p-or')").run(LOCAL_OWNER);
  old.prepare("INSERT INTO provider_default_models (owner_id, provider_id, model) VALUES (?, 'p-or', 'm1')").run(LOCAL_OWNER);
  old.close();

  const db = openDb(dbPath);
  const vault = createVault(db, key);
  assert.deepEqual(vault.list(LOCAL_OWNER).map((p) => p.id), ["p-or", "p-cl"]);
  assert.equal(vault.useSecret(LOCAL_OWNER, "p-or" as ProviderId, (s) => s), API_KEY);
  assert.deepEqual(vault.keys(LOCAL_OWNER).get("p-or"), { last4: null });
  assert.equal(vault.states(LOCAL_OWNER).get("p-or")?.defaultModel, "m1");
  assert.equal(vault.states(LOCAL_OWNER).get("p-or")?.isDefault, true);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
});
