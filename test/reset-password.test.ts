import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createAuth } from "../src/auth/auth.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";

const RESET = join(import.meta.dirname, "..", "src", "auth", "reset-password.ts");
const OLD = "the old password here";
const NEW = "a brand new password";

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "deorbital-reset-"));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

/** Run `npm run reset-password` against the temporary data folder, typing `input` into it. */
const reset = (input: string) => {
  const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", RESET], {
    env: { ...process.env, DEORBITAL_DATA_DIR: dataDir },
    input,
    encoding: "utf8",
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
};

/** Open the data folder as the server would, run `fn` against its sign-in, and close it. */
async function withAuth<T>(fn: (auth: ReturnType<typeof createAuth>) => Promise<T>): Promise<T> {
  const db = openDb(join(dataDir, "app.db"));
  try {
    return await fn(createAuth(db, { required: true }));
  } finally {
    db.close();
  }
}

test("reset-password replaces the password and ends every session", async () => {
  const sessions = await withAuth(async (auth) => {
    await auth.setPassword(LOCAL_OWNER, OLD);
    return [(await auth.signIn(LOCAL_OWNER, OLD))!, (await auth.signIn(LOCAL_OWNER, OLD))!];
  });

  const run = reset(`${NEW}\n${NEW}\n`);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /replaced the password in .*app\.db and signed out every browser/);

  await withAuth(async (auth) => {
    for (const token of sessions) assert.equal(auth.ownerOf(token), null);
    assert.equal(await auth.signIn(LOCAL_OWNER, OLD), null);
    assert.notEqual(await auth.signIn(LOCAL_OWNER, NEW), null);
  });
});

test("reset-password sets the first password when none is set", async () => {
  await withAuth(async (auth) => assert.equal(auth.hasPassword(LOCAL_OWNER), false));
  const run = reset(`${NEW}\n${NEW}\n`);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /set a password/);
  await withAuth(async (auth) => assert.notEqual(await auth.signIn(LOCAL_OWNER, NEW), null));
});

test("reset-password changes nothing when the two passwords differ, one is too short, or there is no database", async () => {
  await withAuth((auth) => auth.setPassword(LOCAL_OWNER, OLD));
  for (const [input, why] of [
    [`${NEW}\n${NEW}x\n`, /not the same/],
    ["short\nshort\n", /at least 12 characters/],
    [`${NEW}\n`, /two lines/],
  ] as const) {
    const run = reset(input);
    assert.equal(run.code, 1);
    assert.match(run.err, why);
    assert.match(run.err, /Nothing changed/);
  }
  await withAuth(async (auth) => assert.notEqual(await auth.signIn(LOCAL_OWNER, OLD), null));

  rmSync(dataDir, { recursive: true, force: true });
  const run = reset(`${NEW}\n${NEW}\n`);
  assert.equal(run.code, 1);
  assert.match(run.err, /no database at/);
});

test("it exits by itself even when whatever feeds it keeps stdin open", async () => {
  const db = openDb(join(dataDir, "app.db"));
  db.close();
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", RESET], { env: { ...process.env, DEORBITAL_DATA_DIR: dataDir } });
  child.stdin.write(`${NEW}\n${NEW}\n`); // and never ends stdin
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(-1);
    }, 15_000);
    child.on("exit", (c) => (clearTimeout(timer), resolve(c)));
  });
  assert.equal(code, 0, "it finished without waiting for end of input");
});
