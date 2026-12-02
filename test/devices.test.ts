import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity, recordAction } from "../src/activity/log.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createDevices, InvalidDevice, MAX_GUESSES, PAIRING_MS, type Devices, type DeviceId } from "../src/devices/devices.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";

let tmp: string;
let db: ReturnType<typeof openDb>;
let devices: Devices;
let clock: Date;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-devices-"));
  db = openDb(join(tmp, "app.db"));
  clock = new Date("2026-12-01T12:00:00Z");
  devices = createDevices(db, { key: loadMasterKey(join(tmp, "vault.key")), now: () => clock });
});
afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const laptop = { name: "Work laptop", platform: "macOS 15.2" };
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
function paired(code = devices.startPairing(LOCAL_OWNER).code) {
  const claimed = devices.claim({ code, ...laptop });
  assert.notEqual(claimed, "invalid");
  return claimed as Exclude<typeof claimed, "invalid">;
}

test("a pairing code is 8 letters from the RFC 8628 alphabet, shown as XXXX-XXXX, for 10 minutes", () => {
  const { code, expiresInSeconds } = devices.startPairing(LOCAL_OWNER);
  assert.match(code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
  assert.equal(expiresInSeconds, 600);
});

test("a good code pairs one laptop, once, and the laptop gets an active record", () => {
  const { code } = devices.startPairing(LOCAL_OWNER);
  const { device, secret } = paired(` ${code.toLowerCase().replace("-", " ")} `);
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(device, {
    id: device.id,
    name: "Work laptop",
    platform: "macOS 15.2",
    status: "active",
    createdAt: "2026-12-01T12:00:00.000Z",
    lastSeenAt: "2026-12-01T12:00:00.000Z",
    revokedAt: null,
  });
  assert.deepEqual(devices.list(LOCAL_OWNER), [device]);

  assert.equal(devices.claim({ code, ...laptop }), "invalid", "the second claim with the same code");
  assert.equal(devices.list(LOCAL_OWNER).length, 1);
});

test("a code works until 10 minutes have passed, and not after", () => {
  const first = devices.startPairing(LOCAL_OWNER).code;
  advance(PAIRING_MS - 1);
  paired(first);

  const second = devices.startPairing(LOCAL_OWNER).code;
  advance(PAIRING_MS);
  assert.equal(devices.claim({ code: second, ...laptop }), "invalid");
});

test(`${MAX_GUESSES} wrong guesses kill the live code, even for the right code after them; one fewer does not`, () => {
  const guess = () => assert.equal(devices.claim({ code: "BBBB-BBBB", ...laptop }), "invalid");

  const survives = devices.startPairing(LOCAL_OWNER).code;
  for (let i = 0; i < MAX_GUESSES - 1; i++) guess();
  paired(survives);

  const dies = devices.startPairing(LOCAL_OWNER).code;
  for (let i = 0; i < MAX_GUESSES; i++) guess();
  assert.equal(devices.claim({ code: dies, ...laptop }), "invalid");
  assert.equal(devices.list(LOCAL_OWNER).length, 1);
});

test("a new code replaces the one before it", () => {
  const old = devices.startPairing(LOCAL_OWNER).code;
  const current = devices.startPairing(LOCAL_OWNER).code;
  assert.equal(devices.claim({ code: old, ...laptop }), "invalid");
  paired(current);
});

test("a bad name or platform is refused without using up the code", () => {
  const { code } = devices.startPairing(LOCAL_OWNER);
  for (const bad of [{ name: "  " }, { name: "x".repeat(81) }, { platform: "" }, { platform: "x".repeat(41) }, { platform: "mac\u0007OS" }]) {
    assert.throws(() => devices.claim({ code, ...laptop, ...bad }), InvalidDevice, JSON.stringify(bad));
  }
  for (let i = 0; i < MAX_GUESSES * 2; i++) assert.throws(() => devices.claim({ code: "BBBB-BBBB", ...laptop, name: "" }), InvalidDevice);
  assert.equal(paired(code).device.name, "Work laptop");
});

test("a laptop's key comes back through credentials and is not in the database as plain text", () => {
  const { device, secret } = paired();
  assert.deepEqual(devices.credentials(device.id), { owner: LOCAL_OWNER, secret });
  assert.equal(devices.credentials("00000000-0000-4000-8000-000000000000"), undefined);
  const stored = db.prepare("SELECT secret FROM devices").get() as { secret: Uint8Array };
  assert.equal(Buffer.from(stored.secret).includes(secret), false);
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM devices").all()).includes(secret), false);
});

test("rename changes the name and checks it", () => {
  const { device } = paired();
  assert.equal(devices.rename(LOCAL_OWNER, device.id, "  Home laptop ")?.name, "Home laptop");
  assert.throws(() => devices.rename(LOCAL_OWNER, device.id, ""), InvalidDevice);
  assert.equal(devices.list(LOCAL_OWNER)[0]!.name, "Home laptop");
});

test("revoke refuses the laptop's key at once, keeps the record, and tells each listener exactly once", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { device } = paired();
  const heard: [DeviceId, OwnerId][] = [];
  devices.onRevoke(() => {
    throw new Error("listener broke");
  });
  devices.onRevoke((id, owner) => heard.push([id, owner]));
  const unsubscribed: DeviceId[] = [];
  devices.onRevoke((id) => unsubscribed.push(id))();

  advance(60_000);
  const revoked = devices.revoke(LOCAL_OWNER, device.id);
  assert.deepEqual(revoked, { ...device, status: "revoked", revokedAt: "2026-12-01T12:01:00.000Z" });
  assert.equal(devices.credentials(device.id), undefined);
  assert.deepEqual(devices.list(LOCAL_OWNER), [revoked]);
  assert.deepEqual(heard, [[device.id, LOCAL_OWNER]]);
  assert.equal(logged.mock.callCount(), 1, "the broken listener was logged");
  assert.deepEqual(unsubscribed, []);

  advance(60_000);
  assert.deepEqual(devices.revoke(LOCAL_OWNER, device.id), revoked, "a second revoke changes nothing");
  assert.equal(heard.length, 1);
});

test("another owner cannot see, rename or revoke the owner's laptop", () => {
  db.prepare("INSERT INTO users (id, name) VALUES ('bob', 'Bob')").run();
  const bob = "bob" as OwnerId;
  const { device } = paired();
  const heard: DeviceId[] = [];
  devices.onRevoke((id) => heard.push(id));

  assert.deepEqual(devices.list(bob), []);
  assert.equal(devices.rename(bob, device.id, "Mine now"), undefined);
  assert.equal(devices.revoke(bob, device.id), undefined);
  assert.deepEqual(devices.list(LOCAL_OWNER), [device], "bob's calls changed nothing");
  assert.deepEqual(heard, []);
});

test("pairing and revoking are in the owner's activity log, with no bot, and never in a bot's activity", () => {
  recordAction(db, { ownerId: LOCAL_OWNER, botId: "b1", action: "bot work" });
  const { device } = paired();
  devices.revoke(LOCAL_OWNER, device.id);
  devices.revoke(LOCAL_OWNER, device.id);

  const rows = db.prepare("SELECT bot_id, action, detail FROM activity_log WHERE owner_id = ? AND bot_id IS NULL ORDER BY id").all(LOCAL_OWNER) as {
    bot_id: null;
    action: string;
    detail: string;
  }[];
  assert.deepEqual(
    rows.map((r) => [r.action, JSON.parse(r.detail)]),
    [
      ["device_paired", { deviceId: device.id, name: "Work laptop", platform: "macOS 15.2", summary: 'Paired the laptop "Work laptop" (macOS 15.2).' }],
      ["device_revoked", { deviceId: device.id, name: "Work laptop", summary: 'Revoked the laptop "Work laptop". It can no longer connect.' }],
    ],
  );
  assert.deepEqual(listActivity(db, { ownerId: LOCAL_OWNER, botId: "b1" }).map((e) => e.action), ["bot work"]);
});
