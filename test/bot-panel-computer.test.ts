import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { COMPUTER_BOUNDS, DEFAULT_COMPUTER, createBots } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");

type Computer = typeof DEFAULT_COMPUTER;
type Values = { deviceId: string; steps: string; minutes: string; spend: string; apps: string };
type Fields = { name: string; instructions: string; providerId: string; model: string; computer?: Values };
type Model = {
  computerFields(c: Computer, activeLaptops: string[]): Values;
  botChanges(stored: Record<string, unknown>, fields: Fields, activeLaptops: string[], latest?: { computer: unknown; laptops: string[] }): Record<string, unknown>;
};
/** The page's bot form model, run as the page has it: the block between its markers, with no DOM. */
function model(): Model {
  const start = PAGE.indexOf("// bot form model: start");
  const end = PAGE.indexOf("// bot form model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot form model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ computerFields, botChanges: (stored, fields, laptops, latest) => botChanges(stored, fields, stored, laptops, latest) })`) as Model;
}
const m = model();
const local = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

const BASE = { name: "Driver", instructions: "Handle the laptop.", providerId: "p1", model: "sonnet" };
const LAPTOP = "laptop-1";
const stored = (computer: Computer) => ({ ...BASE, tools: ["computer"], computer });
const asked = (computer: Computer, active = [LAPTOP]) => ({ ...BASE, computer: m.computerFields(computer, active) });

function panel(): string {
  const start = PAGE.indexOf('<aside id="bot-panel"');
  assert.ok(start > 0, "the page has the bot panel");
  return PAGE.slice(start, PAGE.indexOf("</aside>", start));
}
const tag = (id: string) => panel().match(new RegExp(`<[a-z]+\\s[^>]*\\bid="${id}"[^>]*>`))?.[0];

test("the panel asks for the laptop, steps, minutes, spend and allowed apps, with the limits the server enforces", () => {
  for (const [id, key] of [["panel-computer-steps", "maxSteps"], ["panel-computer-minutes", "maxMinutes"], ["panel-computer-spend", "maxSpendUsd"]] as const) {
    const input = tag(id);
    assert.ok(input, `the panel has ${id}`);
    const [min, max] = COMPUTER_BOUNDS[key];
    assert.match(input, new RegExp(`\\bmin="${min}"`));
    assert.match(input, new RegExp(`\\bmax="${max}"`));
    assert.match(input, /\brequired\b/);
  }
  assert.match(tag("panel-computer-spend")!, /step="0\.01"/);
  assert.ok(tag("panel-computer-device"), "the panel has a laptop picker");
  assert.ok(tag("panel-computer-apps"), "the panel has the allowed apps");
  assert.ok(tag("panel-computer-cli-note"), "the panel has the note for the command-line tools");
});

test("the computer fields are in the panel's own group, hidden until the bot has the computer tool", () => {
  const group = tag("panel-computer");
  assert.ok(group, "the five rows sit in one group");
  assert.match(group, /\bhidden\b/, "which starts hidden");
});

test("with the page's defaults filled in and nothing touched, the panel sends nothing: they are the server's defaults", () => {
  assert.deepEqual(local(m.computerFields(DEFAULT_COMPUTER, [])), { deviceId: "", steps: "30", minutes: "15", spend: "0.25", apps: "" });
  assert.deepEqual(local(m.botChanges(stored(DEFAULT_COMPUTER), asked(DEFAULT_COMPUTER, []), [])), {});
});

test("a change to one computer field sends the whole computer settings, with the apps as the server takes them", () => {
  const fields = asked(DEFAULT_COMPUTER);
  const changes = local(m.botChanges(stored(DEFAULT_COMPUTER), { ...fields, computer: { ...fields.computer!, deviceId: LAPTOP, steps: "10", apps: "gedit\n  firefox: GitHub \n\n" } }, [LAPTOP]));
  assert.deepEqual(changes, { computer: { deviceId: LAPTOP, maxSteps: 10, maxMinutes: 15, maxSpendUsd: 0.25, allowedApps: [{ app: "gedit" }, { app: "firefox", title: "GitHub" }] } });
});

test("a laptop that was revoked shows as no laptop and is no change, until another computer field is saved", () => {
  const revoked = { ...DEFAULT_COMPUTER, deviceId: "gone" } as unknown as Computer;
  const fields = asked(revoked, [LAPTOP]);
  assert.equal(fields.computer!.deviceId, "");
  assert.deepEqual(local(m.botChanges(stored(revoked), fields, [LAPTOP])), {});
  const changes = local(m.botChanges(stored(revoked), { ...fields, computer: { ...fields.computer!, minutes: "20" } }, [LAPTOP]));
  assert.deepEqual(changes, { computer: { ...DEFAULT_COMPUTER, maxMinutes: 20 } });
});

test("a limit changed in another tab while the panel was open is kept when another limit is saved from the panel", () => {
  const fields = asked(DEFAULT_COMPUTER);
  const now = { ...stored(DEFAULT_COMPUTER), computer: { ...DEFAULT_COMPUTER, maxMinutes: 99, allowedApps: [{ app: "firefox" }] } };
  const changes = local(m.botChanges(stored(DEFAULT_COMPUTER), { ...fields, computer: { ...fields.computer!, steps: "10" } }, [LAPTOP], { computer: now.computer, laptops: [LAPTOP] }));
  assert.deepEqual(changes, { computer: { ...DEFAULT_COMPUTER, maxSteps: 10, maxMinutes: 99, allowedApps: [{ app: "firefox" }] } });
});

test("an untouched allowlist goes back as stored, even a rule that looks like another rule when typed, and a laptop paired since is kept", () => {
  const odd = { ...DEFAULT_COMPUTER, allowedApps: [{ app: "app:profile" }] };
  const fields = asked(odd);
  const edit = { ...fields, computer: { ...fields.computer!, steps: "10" } };
  assert.deepEqual(local(m.botChanges(stored(odd), edit, [LAPTOP]))["computer"], { ...odd, maxSteps: 10 });
  const pairedLater = { computer: { ...odd, deviceId: "laptop-2" }, laptops: [LAPTOP, "laptop-2"] };
  assert.deepEqual(local(m.botChanges(stored(odd), edit, [LAPTOP], pairedLater))["computer"], { ...odd, deviceId: "laptop-2", maxSteps: 10 });
});

test("a stored rule with a carriage return, which a textarea cannot hold, is no edit and goes back as stored", () => {
  const cr = { ...DEFAULT_COMPUTER, allowedApps: [{ app: "firefox", title: "a\rb" }] };
  const fields = asked(cr);
  assert.equal(fields.computer!.apps.includes("\r"), false);
  const edit = { ...fields, computer: { ...fields.computer!, steps: "10" } };
  assert.deepEqual(local(m.botChanges(stored(cr), edit, [LAPTOP]))["computer"], { ...cr, maxSteps: 10 });
});

test("a field the panel does not show for this bot is not sent", () => {
  assert.deepEqual(local(m.botChanges(stored(DEFAULT_COMPUTER), BASE, [])), {});
});

test("set a laptop and 10 steps in the panel, save, reload: the server keeps what the panel sent, and the rest as it was", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-panel-computer-"));
  const db = openDb(join(tmp, "app.db"));
  try {
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
    const unused = (): never => {
      throw new Error("not used by this test");
    };
    const settings = createSettingsApi({ vault, bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } });
    const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
    db.prepare("INSERT INTO devices (id, owner_id, name, platform, secret, created_at) VALUES (?, ?, 'Test laptop', 'Linux', x'00', '2026-12-02T10:00:00Z')").run(LAPTOP, LOCAL_OWNER);
    const made = await settings.createBot(LOCAL_OWNER, { ...BASE, providerId: provider.id, tools: ["computer"], skills: [] });
    const open = local(settings.getBot(LOCAL_OWNER, made.id));
    assert.deepEqual(open.computer, DEFAULT_COMPUTER, "a bot made without computer settings starts on the defaults the panel shows");

    const fields = { ...asked(open.computer), name: open.name };
    const changes = m.botChanges({ ...open, tools: open.tools }, { ...fields, providerId: open.providerId, model: open.model, computer: { ...fields.computer!, deviceId: LAPTOP, steps: "10" } }, [LAPTOP]);
    await settings.updateBot(LOCAL_OWNER, made.id, changes as never);

    const reloaded = local(settings.getBot(LOCAL_OWNER, made.id));
    assert.equal(reloaded.computer.deviceId, LAPTOP);
    assert.equal(reloaded.computer.maxSteps, 10);
    assert.deepEqual({ ...reloaded, computer: { ...reloaded.computer, deviceId: null, maxSteps: 30 } }, open);
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
