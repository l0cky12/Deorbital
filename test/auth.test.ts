import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { test } from "node:test";
import { createAuth, SESSION_MS, signInMode } from "../src/auth/auth.ts";
import { hashPassword, verifyPassword } from "../src/auth/password.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";

const PASSWORD = "correct horse battery";

test("a password hash names OWASP's scrypt cost and verifies only the same password", async () => {
  const stored = await hashPassword(PASSWORD);
  assert.match(stored, /^scrypt\$N=131072,r=8,p=1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.equal(Buffer.from(stored.split("$")[2]!, "base64").length, 16, "16-byte salt");
  assert.equal(Buffer.from(stored.split("$")[3]!, "base64").length, 64, "64-byte key");
  assert.equal(await verifyPassword(PASSWORD, stored), true);
  assert.equal(await verifyPassword("correct horse batterY", stored), false);
  assert.notEqual(await hashPassword(PASSWORD), stored, "each hash has its own salt");
});

test("verify reads the cost from the stored string, not from the current constants", async () => {
  const salt = randomBytes(16);
  const key = scryptSync(PASSWORD, salt, 32, { N: 1024, r: 4, p: 2 });
  const stored = `scrypt$N=1024,r=4,p=2$${salt.toString("base64")}$${key.toString("base64")}`;
  assert.equal(await verifyPassword(PASSWORD, stored), true);
  assert.equal(await verifyPassword("something else entirely", stored), false);
});

test("Node refuses OWASP's scrypt cost at the default maxmem, so the raised limit is needed", () => {
  assert.throws(() => scryptSync(PASSWORD, randomBytes(16), 64, { N: 131072, r: 8, p: 1 }), /memory limit exceeded|maxmem|Invalid scrypt param/i);
});

test("a password must be 12 to 128 characters", async () => {
  const auth = createAuth(openDb(":memory:"), { required: true });
  await assert.rejects(auth.setPassword(LOCAL_OWNER, "short"), /at least 12/);
  await assert.rejects(auth.setPassword(LOCAL_OWNER, "x".repeat(129)), /at most 128/);
  assert.equal(auth.hasPassword(LOCAL_OWNER), false);
});

test("sessions are stored hashed, end on sign-out, and expire after 30 days", async () => {
  const db = openDb(":memory:");
  let clock = new Date("2026-12-01T00:00:00Z");
  const auth = createAuth(db, { required: true, now: () => clock });
  assert.equal(await auth.signIn(LOCAL_OWNER, PASSWORD), null, "no password yet");
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  assert.equal(await auth.signIn(LOCAL_OWNER, "not the password"), null);

  const token = (await auth.signIn(LOCAL_OWNER, PASSWORD))!;
  assert.equal(auth.ownerOf(token), LOCAL_OWNER);
  const dump = JSON.stringify(db.prepare("SELECT * FROM sessions").all());
  assert.equal(dump.includes(token), false, "the raw token is not in the database");
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM owner_passwords").all()).includes(PASSWORD), false);

  clock = new Date(clock.getTime() + SESSION_MS - 1);
  assert.equal(auth.ownerOf(token), LOCAL_OWNER);
  clock = new Date(clock.getTime() + 1);
  assert.equal(auth.ownerOf(token), null, "expired");

  const second = (await auth.signIn(LOCAL_OWNER, PASSWORD))!;
  assert.equal(db.prepare("SELECT count(*) AS n FROM sessions").get()!.n, 1, "the expired session was cleared on sign-in");
  auth.signOut(second);
  assert.equal(auth.ownerOf(second), null);
});

test("setting a new password ends every session", async () => {
  const auth = createAuth(openDb(":memory:"), { required: true });
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const a = (await auth.signIn(LOCAL_OWNER, PASSWORD))!;
  await auth.setPassword(LOCAL_OWNER, "a whole new password");
  assert.equal(auth.ownerOf(a), null);
  assert.equal(await auth.signIn(LOCAL_OWNER, PASSWORD), null);
  assert.notEqual(await auth.signIn(LOCAL_OWNER, "a whole new password"), null);
});

test("sign-in can be turned off only on a loopback HOST", () => {
  assert.deepEqual(signInMode({}), { required: true });
  assert.deepEqual(signInMode({ HOST: "0.0.0.0" }), { required: true });
  assert.deepEqual(signInMode({ DEORBITAL_NO_SIGN_IN: "true" }), { required: true }, "only 1 turns it off");
  for (const HOST of [undefined, "127.0.0.1", "::1"]) {
    assert.deepEqual(signInMode({ DEORBITAL_NO_SIGN_IN: "1", HOST }), { required: false }, String(HOST));
  }
  for (const HOST of ["0.0.0.0", "::", "192.168.1.5", "example.com"]) {
    assert.throws(() => signInMode({ DEORBITAL_NO_SIGN_IN: "1", HOST }), /only allowed when HOST is/, HOST);
  }
});

test("two first-run setups at once leave one password and one session; the loser is told a password exists", async () => {
  const db = openDb(":memory:");
  const auth = createAuth(db, { required: true });
  const [a, b] = await Promise.all([auth.createFirstPassword(LOCAL_OWNER, PASSWORD), auth.createFirstPassword(LOCAL_OWNER, "another long password")]);
  assert.equal([a, b].filter((t) => t !== null).length, 1);
  const winner = a !== null ? PASSWORD : "another long password";
  assert.ok(await auth.signIn(LOCAL_OWNER, winner), "the winner's password is the one kept");
  assert.equal(await auth.signIn(LOCAL_OWNER, a !== null ? "another long password" : PASSWORD), null);
});

test("a sign-in that checked the old password while a reset landed gets no session", async () => {
  const db = openDb(":memory:");
  const auth = createAuth(db, { required: true });
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const racing = auth.signIn(LOCAL_OWNER, PASSWORD); // reads the stored hash now, finishes hashing later
  db.prepare("UPDATE owner_passwords SET hash = 'replaced by a reset'").run(); // what reset-password does in the meantime
  db.prepare("DELETE FROM sessions").run();
  assert.equal(await racing, null);
  assert.equal((db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n, 0);
});

test("the opt-out is refused for a host name, which the system could resolve to any address", () => {
  assert.throws(() => signInMode({ DEORBITAL_NO_SIGN_IN: "1", HOST: "localhost" }), /only allowed when HOST is 127\.0\.0\.1 or ::1/);
});
