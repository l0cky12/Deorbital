import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.ts";
import { openDb } from "../src/db/open.ts";
import { DatabaseSync } from "node:sqlite";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { PROVIDER_KINDS, createVault, type NewProvider } from "../src/vault/vault.ts";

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
    const input: NewProvider = kind === "openrouter" ? openrouter(kind) : { name: kind, kind };
    assert.equal(vault.add(BOB, input).kind, kind);
  }
});

test("the database refuses illegal provider rows even without the vault", () => {
  const { db } = setup();
  const insert = (id: string, name: string, kind: string, secret: Uint8Array | null) =>
    db.prepare("INSERT INTO providers (id, owner_id, name, kind, secret) VALUES (?, 'local', ?, ?, ?)").run(id, name, kind, secret);

  assert.throws(() => insert("1", "x", "openrouter", null), /CHECK/);
  assert.throws(() => insert("2", "x", "claude_cli", new Uint8Array([1])), /CHECK/);
  assert.throws(() => insert("3", "x", "carrier_pigeon", null), /CHECK/);
  assert.throws(() => insert("4", "", "claude_cli", null), /CHECK/);
  insert("5", "dup", "claude_cli", null);
  assert.throws(() => insert("6", "dup", "claude_cli", null), /UNIQUE/);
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
