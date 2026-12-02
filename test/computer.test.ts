import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity } from "../src/activity/log.ts";
import { listPending, resolveApproval, setRule, type Approval } from "../src/approvals/approvals.ts";
import { createBots, DEFAULT_COMPUTER, InvalidBot, type Bot, type Bots, type ComputerSettings } from "../src/bots/bots.ts";
import { createChat, type Chat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import type { Action } from "../src/devices/actions.ts";
import { createDevices, type DeviceId, type Devices } from "../src/devices/devices.ts";
import { createLink, type Link } from "../src/devices/link.ts";
import { getScreenshot } from "../src/devices/screenshots.ts";
import { DROPPED_SCREENSHOT, SCREENSHOT_NOTE } from "../src/providers/openrouter.ts";
import { createProviders } from "../src/providers/providers.ts";
import type { ComputerApproval } from "../src/tools/computer.ts";
import { coordinatesOf, toPixels } from "../src/tools/computer.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { setCap } from "../src/usage/usage.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault, type Vault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createLinkApi } from "../src/web/link.ts";

const SCREEN = { width: 1280, height: 800 };
/** Not a real JPEG: the server stores and forwards the bytes and never decodes them. */
const JPEG = Buffer.from("fake jpeg bytes").toString("base64");

let tmp: string;
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-computer-"));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  rmSync(tmp, { recursive: true, force: true });
});

type Part = { type: string; text?: string; image_url?: { url: string } };
type Wire = { model: string; messages: { role: string; content?: string | Part[] | null; tool_call_id?: string }[]; tool_choice?: unknown; tools?: { function: { name: string; description: string } }[] };

/**
 * A stand-in OpenRouter. `answer` sees each request and returns the assistant message. The n-th reply reports
 * `costs[n - 1]`, or the last of `costs`; null reports no cost. `status` answers every request with that error instead.
 */
async function stubOpenRouter(answer: (body: Wire, n: number) => Record<string, unknown>, costs: (number | null)[], status?: number) {
  const seen: Wire[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const wire = JSON.parse(body) as Wire;
      seen.push(wire);
      if (status) return res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: `stub ${status}` } }));
      const cost = costs[Math.min(seen.length, costs.length) - 1];
      const usage = { prompt_tokens: 100, completion_tokens: 10, ...(cost === null ? {} : { cost }) };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: answer(wire, seen.length) }], usage }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

let callIds = 0;
const computerCall = (args: Record<string, unknown>) => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id: `call_${++callIds}`, type: "function", function: { name: "computer", arguments: JSON.stringify(args) } }],
});
const say = (text: string) => ({ role: "assistant", content: text });
/** The model's script: the n-th reply, then text once the script runs out. */
const script = (...steps: Record<string, unknown>[]) => (_w: Wire, n: number) => steps[n - 1] ?? say("Done.");

/**
 * A paired laptop on the real link, with no HTTP in between. It answers every action with a screenshot after `delayMs`,
 * and records what it was asked to do. `onAction` runs before it answers.
 */
function fakeLaptop(link: Link, devices: Devices, opts: { onAction?: (a: Action) => void; result?: (a: Action) => unknown } = {}) {
  const { device, secret } = devices.claim({ code: devices.startPairing(LOCAL_OWNER).code, name: "Work laptop", platform: "Linux" }) as { device: { id: DeviceId }; secret: string };
  const actions: Action[] = [];
  link.open(device.id, { owner: LOCAL_OWNER, secret }, {
    send(frame) {
      const message = JSON.parse(frame.body) as { type: string; id: string; action: Action };
      if (message.type !== "action") return;
      actions.push(message.action);
      setImmediate(() => {
        opts.onAction?.(message.action);
        const result = opts.result?.(message.action) ?? { ok: true, screenshot: { mime: "image/jpeg", data: JPEG, ...SCREEN } };
        link.result(device.id, message.id, { result });
      });
    },
    close() {},
  }, { platform: "Linux", screen: SCREEN });
  return { id: device.id, actions };
}

/** Play the owner: answer each approval request as `decide` says, until stopped. */
function owner(db: ReturnType<typeof openDb>, decide: (a: Approval) => "approved" | "denied" | "wait" = () => "approved") {
  const asked: Approval[] = [];
  const timer = setInterval(() => {
    for (const a of listPending(db, { ownerId: LOCAL_OWNER })) {
      if (asked.some((b) => b.id === a.id)) continue;
      const decision = decide(a);
      if (decision === "wait") continue;
      asked.push(a);
      resolveApproval(db, { ownerId: LOCAL_OWNER, id: a.id, decision });
    }
  }, 2);
  timer.unref(); // a test that fails before stop() must not hold the runner open
  return { asked, stop: () => clearInterval(timer) };
}

type Setup = { db: ReturnType<typeof openDb>; vault: Vault; bots: Bots; devices: Devices; link: Link; chat: Chat; bot: Bot; laptop: ReturnType<typeof fakeLaptop>; clock: { now: Date } };

async function setup(
  answer: (body: Wire, n: number) => Record<string, unknown>,
  o: { model?: string; computer?: Partial<ComputerSettings>; cost?: number | null; costs?: (number | null)[]; status?: number; laptop?: Parameters<typeof fakeLaptop>[2]; tools?: Bot["tools"] } = {},
): Promise<Setup & { seen: Wire[] }> {
  const { base, seen } = await stubOpenRouter(answer, o.costs ?? [o.cost === undefined ? 0.001 : o.cost], o.status);
  const db = openDb(join(tmp, "app.db"));
  const key = loadMasterKey(join(tmp, "vault.key"));
  const vault = createVault(db, key);
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const clock = { now: new Date("2026-12-02T10:00:00Z") };
  const devices = createDevices(db, { key });
  const link = createLink(db, { devices });
  const laptop = fakeLaptop(link, devices, o.laptop);
  const provider = vault.add(LOCAL_OWNER, { name: "OpenRouter", kind: "openrouter", apiKey: "test-key" });
  const bot = bots.create(LOCAL_OWNER, {
    name: "Driver",
    instructions: "",
    selection: { providerId: provider.id, model: o.model ?? "z-ai/glm-5.3-flash" },
    tools: o.tools ?? ["computer"],
    computer: { ...DEFAULT_COMPUTER, deviceId: laptop.id, ...o.computer },
  });
  const toolbox = createToolbox(db, { approvalPollMs: 2, computer: { link, devices, now: () => clock.now } });
  const chat = createChat(db, bots, createProviders(db, vault, { openRouter: { baseUrl: base }, retry: { maxRetries: 0 } }), toolbox);
  return { db, vault, bots, devices, link, chat, bot, laptop, clock, seen };
}

async function ask(s: Setup, text = "Open the settings app."): Promise<string> {
  const conv = s.chat.start(LOCAL_OWNER, s.bot.id);
  return (await s.chat.send(LOCAL_OWNER, conv.id, text)).assistant.content;
}

const images = (w: Wire): string[] =>
  w.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image_url").map((p) => p.image_url!.url) : []));
const texts = (w: Wire): string[] => w.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "text").map((p) => p.text!) : []));
const toolResults = (w: Wire) => w.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content as string) as Record<string, unknown>);

// ---- the loop ------------------------------------------------------------------------------------------

test("a full loop: each action waits for the owner, runs on the laptop, and the screenshot after it reaches the model and the log", async () => {
  const s = await setup(script(computerCall({ action: "screenshot" }), computerCall({ action: "click", x: 100, y: 200 })));
  setRule(s.db, { ownerId: LOCAL_OWNER, botId: s.bot.id, tool: "computer", rule: "allow" });
  const person = owner(s.db);

  const reply = await ask(s);
  person.stop();

  assert.equal(reply, "Done.");
  assert.deepEqual(s.laptop.actions, [{ type: "screenshot" }, { type: "click", x: 100, y: 200 }]);
  assert.deepEqual(person.asked.map((a) => a.summary), ['Take a screenshot of "Work laptop"', 'Click at (100, 200) on "Work laptop"'], "an allow rule still asks");

  const def = s.seen[0].tools!.find((t) => t.function.name === "computer")!;
  assert.match(def.function.description, /x and y are pixels of the latest screenshot/);
  assert.equal(images(s.seen[0]).length, 0);
  assert.deepEqual(images(s.seen[1]), [`data:image/jpeg;base64,${JPEG}`], "the screenshot goes in a user message after the tool result");
  assert.ok(texts(s.seen[1]).includes(SCREENSHOT_NOTE));
  assert.deepEqual(toolResults(s.seen[1]).at(-1), { ok: true, screen: SCREEN, note: "The new screenshot is in the next message." });

  const log = listActivity(s.db, { ownerId: LOCAL_OWNER, botId: s.bot.id, kind: "action" }).reverse();
  assert.deepEqual(log.map((e) => (e.detail as { action: Action }).action), s.laptop.actions);
  const shotIds = log.map((e) => (e.detail as { screenshotId: number }).screenshotId);
  for (const id of shotIds) assert.equal(getScreenshot(s.db, LOCAL_OWNER, id)?.data.toString("base64"), JPEG);
  assert.notEqual(shotIds[0], shotIds[1], "each action keeps the screenshot taken after it");

  const card = person.asked[1].detail as ComputerApproval;
  assert.deepEqual(card, { action: { type: "click", x: 100, y: 200 }, screenshotId: shotIds[0], screen: SCREEN }, "the click's card shows the screen it was aimed at");
});

test("a block rule still blocks: nothing reaches the laptop and nobody is asked", async () => {
  const s = await setup(script(computerCall({ action: "screenshot" })));
  setRule(s.db, { ownerId: LOCAL_OWNER, botId: s.bot.id, tool: "computer", rule: "block" });
  assert.equal(await ask(s), "Done.");
  assert.deepEqual(s.laptop.actions, []);
  assert.equal(toolResults(s.seen[1])[0].reason, "blocked");
  assert.equal(listPending(s.db, { ownerId: LOCAL_OWNER }).length, 0);
});

test("a denied approval stops that action, and the model hears why", async () => {
  const s = await setup(script(computerCall({ action: "screenshot" }), computerCall({ action: "click", x: 5, y: 5 })));
  const person = owner(s.db, (a) => (a.summary.startsWith("Click") ? "denied" : "approved"));
  assert.equal(await ask(s), "Done.");
  person.stop();
  assert.deepEqual(s.laptop.actions, [{ type: "screenshot" }]);
  assert.equal(toolResults(s.seen[2]).at(-1)!.reason, "denied");
});

test("an action before any screenshot, or a point off the screen, is refused without asking", async () => {
  const s = await setup(
    script(
      computerCall({ action: "click", x: 5, y: 5 }),
      computerCall({ action: "type", text: "hello" }),
      computerCall({ action: "screenshot" }),
      computerCall({ action: "click", x: 1280, y: 10 }),
      computerCall({ action: "click", x: 3, y: 4, button: null }),
    ),
  );
  const person = owner(s.db);
  await ask(s);
  person.stop();
  assert.match(String(toolResults(s.seen[1])[0].message), /take a screenshot first/);
  assert.match(String(toolResults(s.seen[2]).at(-1)!.message), /take a screenshot first/, "keys and text too, so the owner sees the screen they go to");
  assert.match(String(toolResults(s.seen[4]).at(-1)!.message), /off the 1280x800 screen/);
  assert.deepEqual(s.laptop.actions, [{ type: "screenshot" }, { type: "click", x: 3, y: 4 }], "a null button is a left click");
  assert.equal(person.asked.length, 2);
});

test("one action per step: a second computer call in the same reply is refused, since it aims at a screen the model has not seen", async () => {
  const both = { role: "assistant", content: null, tool_calls: [0, 1].map((i) => ({ id: `both_${i}`, type: "function", function: { name: "computer", arguments: JSON.stringify(i === 0 ? { action: "screenshot" } : { action: "wait", ms: 5 }) } })) };
  const s = await setup(script(both));
  const person = owner(s.db);
  await ask(s);
  person.stop();
  assert.deepEqual(s.laptop.actions, [{ type: "screenshot" }]);
  assert.equal(toolResults(s.seen[1])[1].reason, "one_action_per_turn");
});

test("only the newest screenshot is sent; older ones become a note, and the tool results stay as the trail", async () => {
  const s = await setup(script(computerCall({ action: "screenshot" }), computerCall({ action: "wait", ms: 10 }), computerCall({ action: "key", key: "ctrl+s" })));
  const person = owner(s.db);
  await ask(s);
  person.stop();
  const last = s.seen.at(-1)!;
  assert.equal(images(last).length, 1);
  assert.equal(texts(last).filter((t) => t === DROPPED_SCREENSHOT).length, 2);
  assert.equal(toolResults(last).length, 3);
  assert.deepEqual(s.laptop.actions.at(-1), { type: "key", keys: "ctrl+s" });
  assert.ok(s.seen.every((w) => images(w).length <= 1), "no request ever carries two screenshots");
});

// ---- limits ----------------------------------------------------------------------------------------------

const forever = () => computerCall({ action: "screenshot" });

test("the step limit replaces the usual 8 rounds: the model gets maxSteps rounds of actions, then must answer", async () => {
  const s = await setup((w) => (w.tool_choice === "none" ? say("Out of steps.") : forever()), { computer: { maxSteps: 12 } });
  const person = owner(s.db);
  assert.equal(await ask(s), "Out of steps.");
  person.stop();
  assert.equal(s.laptop.actions.length, 12, "more than the 8 rounds other tools get");
  assert.equal(s.seen.length, 13);
});

test("the time limit ends the run before the next step", async () => {
  let s: Setup;
  s = await setup(forever, { computer: { maxMinutes: 15 }, laptop: { onAction: () => (s.clock.now = new Date(s.clock.now.getTime() + 6 * 60_000)) } });
  const person = owner(s.db);
  assert.equal(await ask(s), "Stopped: this run reached its limit of 15 minutes.");
  person.stop();
  assert.equal(s.laptop.actions.length, 3, "6, 12, then 18 minutes: no fourth step");
});

test("spend is checked before every step: the run stops before a step would pass its limit", async () => {
  const s = await setup(forever, { cost: 0.004, computer: { maxSpendUsd: 0.01 } });
  const person = owner(s.db);
  assert.equal(await ask(s), "Stopped: another step would pass this run's spend limit of $0.0100 ($0.0080 spent).");
  person.stop();
  assert.equal(s.seen.length, 2, "$0.004 + $0.004, and a third would make $0.012");
});

test("the bot's daily cap is checked before every step too, counting what the run has spent so far", async () => {
  const s = await setup(forever, { cost: 0.004, computer: { maxSpendUsd: 50 } });
  setCap(s.db, LOCAL_OWNER, s.bot.id, 0.01);
  const person = owner(s.db);
  assert.match(await ask(s), /^Stopped: another step would reach Driver's daily cap of \$0\.0100\.$/);
  person.stop();
  assert.equal(s.seen.length, 2);
});

test("a reply with no cost ends the run, because the spend limit cannot be checked", async () => {
  const s = await setup(forever, { cost: null });
  const person = owner(s.db);
  assert.match(await ask(s), /did not say what the last step cost/);
  person.stop();
  assert.equal(s.seen.length, 1);
});

test("a later step with no cost also ends the run, though earlier steps reported theirs", async () => {
  const s = await setup(forever, { costs: [0.001, null] });
  const person = owner(s.db);
  assert.match(await ask(s), /did not say what the last step cost/);
  person.stop();
  assert.equal(s.seen.length, 2);
});

test("a computer run never falls back to the owner's fallback model", async () => {
  const s = await setup(() => ({}), { status: 429 });
  s.vault.add(LOCAL_OWNER, { name: "Second", kind: "openrouter", apiKey: "k2" });
  const second = s.vault.list(LOCAL_OWNER).find((p) => p.name === "Second")!;
  createProviders(s.db, s.vault).setFallback(LOCAL_OWNER, { providerId: second.id, model: "google/gemma-4-31b-it:free" });
  await assert.rejects(ask(s));
  assert.ok(s.seen.every((w) => w.model === "z-ai/glm-5.3-flash"), "only the bot's own model was asked");
});

test("Stop ends the run while an approval waits: the request is denied and nothing more is sent", async () => {
  const s = await setup(forever);
  const stop = createLinkApi({ db: s.db, devices: s.devices, link: s.link });
  const person = owner(s.db, () => {
    stop.stop(LOCAL_OWNER);
    return "wait";
  });
  assert.equal(await ask(s), "Stopped: the laptop was stopped or unpaired, so nothing more was sent to it.");
  person.stop();
  assert.deepEqual(s.laptop.actions, []);
  assert.equal(s.seen.length, 1);
});

test("the laptop's own error goes back to the model as the result, and the log says the action failed", async () => {
  const s = await setup(script(computerCall({ action: "screenshot" })), { laptop: { result: () => ({ ok: false, error: "the screen is locked" }) } });
  const person = owner(s.db);
  await ask(s);
  person.stop();
  assert.deepEqual(toolResults(s.seen[1])[0], { ok: false, reason: "laptop_error", message: "the screen is locked" });
  assert.equal(images(s.seen[1]).length, 0);
  const [entry] = listActivity(s.db, { ownerId: LOCAL_OWNER, botId: s.bot.id, kind: "action" });
  assert.deepEqual([(entry.detail as { outcome: string }).outcome, (entry.detail as { screenshotId: null }).screenshotId], ["failed", null]);
});

// ---- coordinates -----------------------------------------------------------------------------------------

test("each model's coordinate system is declared: GLM answers in pixels, Gemma on a 0 to 1000 grid", () => {
  assert.equal(coordinatesOf("z-ai/glm-5.3-flash"), "pixels");
  assert.equal(coordinatesOf("google/gemma-4-31b-it:free"), "grid_1000");
  assert.equal(coordinatesOf("some/unmeasured-model"), "pixels");
  assert.deepEqual(toPixels("pixels", { x: 640, y: 400 }, SCREEN), { x: 640, y: 400 });
  assert.deepEqual(toPixels("grid_1000", { x: 500, y: 500 }, SCREEN), { x: 640, y: 400 });
  assert.deepEqual(toPixels("grid_1000", { x: 1000, y: 1000 }, SCREEN), { x: 1279, y: 799 }, "the far edge stays on the screen");
  assert.deepEqual(toPixels("grid_1000", { x: 0, y: 0 }, SCREEN), { x: 0, y: 0 });
});

test("a grid model's click reaches the laptop in screenshot pixels, and its card and log say so", async () => {
  const s = await setup(script(computerCall({ action: "screenshot" }), computerCall({ action: "click", x: 500, y: 250 })), { model: "google/gemma-4-31b-it:free" });
  const person = owner(s.db);
  await ask(s);
  person.stop();
  assert.match(s.seen[0].tools!.find((t) => t.function.name === "computer")!.function.description, /run from 0 to 1000/);
  assert.deepEqual(s.laptop.actions.at(-1), { type: "click", x: 640, y: 200 });
  assert.equal(person.asked[1].summary, 'Click at (640, 200) on "Work laptop"');
});

// ---- who can have the tool -------------------------------------------------------------------------------

test("a bot on the Claude or Codex CLI cannot be given the computer tool", async () => {
  const s = await setup(script());
  for (const kind of ["claude_cli", "codex_cli"] as const) {
    const cli = s.vault.add(LOCAL_OWNER, { name: kind, kind });
    assert.throws(
      () => s.bots.create(LOCAL_OWNER, { name: `On ${kind}`, instructions: "", selection: { providerId: cli.id, model: "m" }, tools: ["computer"] }),
      (err: unknown) => err instanceof InvalidBot && /only a bot on an OpenRouter model/.test(err.message),
    );
    assert.throws(() => s.bots.update(LOCAL_OWNER, s.bot.id, { selection: { providerId: cli.id, model: "m" } }), InvalidBot, "nor moved to one while it has it");
  }
});

test("the tool is offered only with a laptop picked, and never to a helper another bot handed a task", async () => {
  const s = await setup(script());
  const toolbox = createToolbox(s.db, { computer: { link: s.link, devices: s.devices } });
  const names = (bot: Bot, source: "chat" | "handoff") => toolbox.forBot(LOCAL_OWNER, bot, undefined, { source })?.definitions.map((d) => d.name);
  assert.deepEqual(names(s.bot, "chat"), ["computer"]);
  assert.equal(names(s.bot, "handoff"), undefined);
  const noLaptop = s.bots.update(LOCAL_OWNER, s.bot.id, { computer: { ...s.bot.computer, deviceId: null } })!;
  assert.equal(names(noLaptop, "chat"), undefined);
  assert.throws(() => s.bots.update(LOCAL_OWNER, s.bot.id, { computer: { ...s.bot.computer, maxSteps: 0 } }), /maxSteps must be a whole number from 1 to 200/);
  assert.throws(() => s.bots.update(LOCAL_OWNER, s.bot.id, { computer: { ...s.bot.computer, deviceId: "nope" as DeviceId } }), /not one of your paired laptops/);
});

test("the approvals API hands the card its screenshot and point, offers no Always allow, and the activity links each screenshot", async () => {
  const s = await setup(script(computerCall({ action: "screenshot" }), computerCall({ action: "click", x: 40, y: 30 })));
  const api = createApprovalsApi({ db: s.db, bots: s.bots });
  let seenCard: (Approval & { alwaysAllow: string }) | undefined;
  const person = owner(s.db, (a) => {
    if (a.summary.startsWith("Click")) {
      seenCard = api.pending(LOCAL_OWNER, s.bot.id)[0];
      assert.throws(() => api.answer(LOCAL_OWNER, a.id, { decision: "always_allow" }), /Every action on a laptop asks you first/);
    }
    return "approved";
  });
  await ask(s);
  person.stop();

  assert.equal(seenCard?.alwaysAllow, "every_action");
  const card = seenCard!.detail as ComputerApproval;
  assert.deepEqual(card.action, { type: "click", x: 40, y: 30 });
  const shot = api.screenshot(LOCAL_OWNER, card.screenshotId!);
  assert.deepEqual([shot.mime, shot.width, shot.height, shot.data.toString("base64")], ["image/jpeg", 1280, 800, JPEG]);
  assert.throws(() => api.screenshot(LOCAL_OWNER, 9999), /no such screenshot/);

  const page = api.activity(LOCAL_OWNER, s.bot.id, new URLSearchParams("kind=action"));
  assert.deepEqual(page.entries.map((e) => e.kind === "action" && typeof e.screenshotId === "number"), [true, true]);
});
