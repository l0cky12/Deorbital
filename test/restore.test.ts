import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createBots } from "../src/bots/bots.ts";
import { backupNow } from "../src/db/backup.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { COMPUTER_TABLES, buildDatabaseAt0025 } from "./fixtures/legacy-computer-db.ts";

const NODE = [process.execPath, "--disable-warning=ExperimentalWarning"];
const RESTORE = join(import.meta.dirname, "..", "src", "db", "restore.ts");

let dataDir: string;
let live: string;
let backups: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "deorbital-restore-"));
  live = join(dataDir, "app.db");
  backups = join(dataDir, "backups");
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

/** Run `npm run restore -- ...args` against the temporary data folder, the way the owner would. */
const restore = (...args: string[]) => {
  const run = spawnSync(NODE[0]!, [...NODE.slice(1), RESTORE, ...args], {
    env: { ...process.env, DEORBITAL_DATA_DIR: dataDir },
    encoding: "utf8",
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
};

const openApp = () => {
  const db = openDb(live);
  const vault = createVault(db, loadMasterKey(join(dataDir, "vault.key")));
  return { db, bots: createBots(db, vault, { workspacesRoot: join(dataDir, "workspaces") }), vault };
};

const addBot = (app: ReturnType<typeof openApp>, name: string) => {
  const provider = app.vault.list(LOCAL_OWNER)[0] ?? app.vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  app.bots.create(LOCAL_OWNER, { name, instructions: "", selection: { providerId: provider.id, model: "sonnet" }, tools: [] });
};

const botNames = (path: string) => {
  const db = openDb(path);
  try {
    return (db.prepare("SELECT name FROM bots ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  } finally {
    db.close();
  }
};

/** A data folder with one backup holding "Researcher", and a live database that has since gained "Writer". */
async function dataFolderWithBackup(): Promise<string> {
  const app = openApp();
  addBot(app, "Researcher");
  const file = await backupNow(app.db, backups, { now: new Date("2026-12-01T12:00:00.123Z") });
  addBot(app, "Writer");
  app.db.close();
  return file;
}

test("with no argument it lists the backups newest first, with the time each was taken", async () => {
  const app = openApp();
  for (const day of ["01", "03", "02"]) await backupNow(app.db, backups, { now: new Date(`2026-12-${day}T08:30:00.000Z`) });
  app.db.close();

  const run = restore();
  assert.equal(run.code, 0, run.err);
  const lines = run.out.split("\n");
  const listed = lines.filter((l) => l.includes("app-2026"));
  assert.deepEqual(
    listed.map((l) => l.trim()),
    [
      "app-20261203T083000000Z.db  taken 2026-12-03 08:30:00 UTC",
      "app-20261202T083000000Z.db  taken 2026-12-02 08:30:00 UTC",
      "app-20261201T083000000Z.db  taken 2026-12-01 08:30:00 UTC",
    ],
  );
  assert.match(run.out, /stop the server/i);
});

test("with no backups it says so", () => {
  const run = restore();
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /no backups/i);
});

test("a listed backup is put in place, and the database it replaces is kept beside it", async () => {
  const file = await dataFolderWithBackup();

  const run = restore("app-20261201T120000123Z.db");
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(botNames(live), ["Researcher"], "the bot from the backup reads back, and nothing written after it");

  const aside = readdirSync(dataDir).filter((f) => f.startsWith("app-") && f.endsWith(".db"));
  assert.equal(aside.length, 1, `one database moved aside, got ${readdirSync(dataDir).join(", ")}`);
  assert.match(aside[0]!, /\d{8}T\d{9}Z/, "its name carries the time");
  assert.ok(run.out.includes(aside[0]!), "the output says where the old database went");
  assert.deepEqual(botNames(join(dataDir, aside[0]!)), ["Researcher", "Writer"], "the old database is whole");
  assert.ok(existsSync(file), "the backup itself stays");
  assert.ok(!readdirSync(dataDir).some((f) => f.startsWith("restoring-") || f.endsWith(".partial")), "no staging files left");
});

test("a backup given by path restores too", async () => {
  const file = await dataFolderWithBackup();
  const run = restore(file);
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(botNames(live), ["Researcher"]);
});

test("rows a crashed server left in the write-ahead log are kept in the database moved aside", async () => {
  await dataFolderWithBackup();
  // A server that wrote a bot and was killed before checkpointing: the row lives only in app.db-wal.
  const crash = spawnSync(
    NODE[0]!,
    [
      ...NODE.slice(1),
      "--input-type=module",
      "-e",
      `import { openDb } from ${JSON.stringify(join(import.meta.dirname, "..", "src", "db", "open.ts"))};
       const db = openDb(${JSON.stringify(live)});
       db.exec("PRAGMA wal_autocheckpoint = 0");
       db.prepare("UPDATE bots SET name = 'Editor' WHERE name = 'Writer'").run();
       process.kill(process.pid, "SIGKILL");`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(crash.signal, "SIGKILL", crash.stderr);
  assert.ok(existsSync(`${live}-wal`), "the crash left a write-ahead log");

  const run = restore("app-20261201T120000123Z.db");
  assert.equal(run.code, 0, run.err);
  const aside = readdirSync(dataDir).find((f) => f.startsWith("app-") && f.endsWith(".db"))!;
  assert.deepEqual(botNames(join(dataDir, aside)), ["Editor", "Researcher"]);
});

test("it refuses while the server has the database open, and changes nothing", async () => {
  await dataFolderWithBackup();
  const server = openDb(live);
  try {
    const before = readdirSync(dataDir).sort();
    const run = restore("app-20261201T120000123Z.db");
    assert.equal(run.code, 1);
    assert.match(run.err, /stop the server/i);
    assert.deepEqual(readdirSync(dataDir).sort(), before);
  } finally {
    server.close();
  }
  assert.deepEqual(botNames(live), ["Researcher", "Writer"]);
});

test("a damaged backup is refused with the reason, and the current database is unchanged", async () => {
  await dataFolderWithBackup();
  const bad = join(backups, "app-20261202T000000000Z.db");
  writeFileSync(bad, "this is not a database, and it is long enough to look like one ".repeat(100));
  const bytes = readFileSync(live);
  const before = readdirSync(dataDir).sort();

  const run = restore("app-20261202T000000000Z.db");
  assert.equal(run.code, 1);
  assert.match(run.err, /app-20261202T000000000Z\.db/);
  assert.match(run.err, /unchanged/);
  assert.deepEqual(readdirSync(dataDir).sort(), before);
  assert.ok(readFileSync(live).equals(bytes), "app.db is byte for byte the same");
  assert.deepEqual(botNames(live), ["Researcher", "Writer"]);
});

test("an empty backup file is refused, and the current database is unchanged", async () => {
  await dataFolderWithBackup();
  writeFileSync(join(backups, "app-20261202T000000000Z.db"), "");
  const bytes = readFileSync(live);
  const run = restore("app-20261202T000000000Z.db");
  assert.equal(run.code, 1);
  assert.match(run.err, /not a Deorbital database/);
  assert.ok(readFileSync(live).equals(bytes));
});

test("a bare name means the backups folder, even when the folder npm ran from has a file of that name", async () => {
  await dataFolderWithBackup();
  const elsewhere = join(dataDir, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "app-20261201T120000123Z.db"), "");
  const run = spawnSync(NODE[0]!, [...NODE.slice(1), RESTORE, "app-20261201T120000123Z.db"], {
    cwd: elsewhere,
    env: { ...process.env, DEORBITAL_DATA_DIR: dataDir, INIT_CWD: elsewhere },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(botNames(live), ["Researcher"]);
});

test("a relative path is read from the folder npm was run in", async () => {
  await dataFolderWithBackup();
  const run = spawnSync(NODE[0]!, [...NODE.slice(1), RESTORE, join("backups", "app-20261201T120000123Z.db")], {
    env: { ...process.env, DEORBITAL_DATA_DIR: dataDir, INIT_CWD: dataDir },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(botNames(live), ["Researcher"]);
});

test("a backup restores into a data folder that does not exist yet, as on a new machine", async () => {
  const file = await dataFolderWithBackup();
  const external = join(tmpdir(), `deorbital-restore-external-${process.pid}.db`);
  copyFileSync(file, external);
  rmSync(dataDir, { recursive: true });
  try {
    const run = restore(external);
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(botNames(live), ["Researcher"]);
    assert.deepEqual(readdirSync(dataDir).sort(), ["app.db"], "no staging folder left");
  } finally {
    rmSync(external, { force: true });
  }
});

test("a backup from a newer build is refused, and the current database is unchanged", async () => {
  const file = await dataFolderWithBackup();
  const newer = new DatabaseSync(file);
  newer.prepare("INSERT INTO schema_migrations (name) VALUES ('9999_from_the_future.sql')").run();
  newer.close();
  const bytes = readFileSync(live);
  const run = restore("app-20261201T120000123Z.db");
  assert.equal(run.code, 1);
  assert.match(run.err, /newer Deorbital.*9999_from_the_future\.sql/);
  assert.ok(readFileSync(live).equals(bytes));
});

test("a read-only backup restores into a database the server can write", async () => {
  const file = await dataFolderWithBackup();
  chmodSync(file, 0o444);
  const run = restore("app-20261201T120000123Z.db");
  assert.equal(run.code, 0, run.err);
  const app = openApp();
  try {
    addBot(app, "Editor");
  } finally {
    app.db.close();
  }
  assert.deepEqual(botNames(live), ["Editor", "Researcher"]);
});

test("a missing backup is refused with the reason, and the current database is unchanged", async () => {
  await dataFolderWithBackup();
  const bytes = readFileSync(live);
  const run = restore("app-20200101T000000000Z.db");
  assert.equal(run.code, 1);
  assert.match(run.err, /no backup at .*app-20200101T000000000Z\.db/i);
  assert.ok(readFileSync(live).equals(bytes));
});

test("sign-in sessions in a backup are ended on restore, but the password is kept", async () => {
  const app = openApp();
  const provider = app.vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  assert.ok(provider);
  app.db.prepare("INSERT INTO owner_passwords (owner_id, hash) VALUES (?, 'scrypt$kept')").run(LOCAL_OWNER);
  app.db.prepare("INSERT INTO sessions (token_hash, owner_id, created_at, expires_at) VALUES ('t', ?, '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z')").run(LOCAL_OWNER);
  await backupNow(app.db, backups);
  app.db.close();
  const done = restore(readdirSync(backups)[0]!);
  assert.equal(done.code, 0, done.err);
  const db = new DatabaseSync(live);
  try {
    assert.equal((db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT hash FROM owner_passwords").get() as { hash: string }).hash, "scrypt$kept");
  } finally {
    db.close();
  }
});

test("a backup taken before computer use was removed restores, and the next start drops its six tables", async () => {
  mkdirSync(backups, { recursive: true });
  const old = join(dataDir, "old.db");
  buildDatabaseAt0025(old);
  const source = new DatabaseSync(old);
  const name = (await backupNow(source, backups, { now: new Date("2026-12-01T12:00:00.123Z") })).split("/").pop()!;
  source.close();
  const done = restore(name);
  assert.equal(done.code, 0, done.err);
  const restored = new DatabaseSync(live);
  try {
    assert.deepEqual({ ...restored.prepare("SELECT status FROM devices").get() }, { status: "active" }, "restore leaves the laptop row as the backup had it");
    assert.equal((restored.prepare("SELECT count(*) AS n FROM pairing_codes").get() as { n: number }).n, 1, "and the pairing code");
  } finally {
    restored.close();
  }
  const db = openDb(live);
  try {
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of COMPUTER_TABLES) assert.ok(!names.includes(t), `${t} is gone after the next start`);
    assert.deepEqual((db.prepare("SELECT name FROM bots ORDER BY name").all() as { name: string }[]).map((r) => r.name), ["Driver", "Writer"]);
  } finally {
    db.close();
  }
});
