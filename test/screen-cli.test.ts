import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listActivity } from "../src/activity/log.ts";
import { resolveApproval, type Approval } from "../src/approvals/approvals.ts";
import { createBots, DEFAULT_COMPUTER, type Bot, type ComputerSettings } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createDevices } from "../src/devices/devices.ts";
import { createLink } from "../src/devices/link.ts";
import { createComputerSecrets } from "../src/devices/secrets.ts";
import { CLAUDE_TESTED, claudeDriver } from "../src/providers/claude.ts";
import { CODEX_LOCKED, CODEX_TESTED, codexDriver } from "../src/providers/codex.ts";
import { createProviders } from "../src/providers/providers.ts";
import { startRelay } from "../src/providers/relay.ts";
import { CLI_RUN } from "../src/tools/computer.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createLinkApi } from "../src/web/link.ts";
import { fakeLaptop, JPEG, owner } from "./fake-laptop.ts";

type Kind = "claude_cli" | "codex_cli";
const KINDS: Kind[] = ["claude_cli", "codex_cli"];
const TESTED: Record<Kind, string> = { claude_cli: CLAUDE_TESTED, codex_cli: CODEX_TESTED };

type Call = { args: Record<string, unknown>; skipPermission?: boolean; parallel?: boolean };
type Plan = { version?: string; calls: Call[]; hang?: boolean; slowExit?: boolean; unknownOption?: string };
type LogEntry = { kind: string; pid?: number; url?: string; argv?: string[]; env?: Record<string, string>; stdin?: string; args?: Record<string, unknown>; result?: { content?: { type: string; text?: string; data?: string }[]; isError?: boolean }; tools?: { name: string; description: string }[] };

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-screen-cli-"));
});
afterEach(() => {
  delete process.env.FAKE_CLI_PLAN;
  rmSync(tmp, { recursive: true, force: true });
});

const screenshot: Call = { args: { action: "screenshot" } };
const click = (x = 100, y = 200): Call => ({ args: { action: "click", x, y } });

async function setup(kind: Kind, plan: Plan, o: { name?: string; computer?: Partial<ComputerSettings>; laptop?: Parameters<typeof fakeLaptop>[2]; secrets?: Record<string, string> } = {}) {
  const db = openDb(join(tmp, "app.db"));
  const key = loadMasterKey(join(tmp, "vault.key"));
  const vault = createVault(db, key);
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const devices = createDevices(db, { key });
  const link = createLink(db, { devices });
  const laptop = fakeLaptop(link, devices, o.laptop);
  const clock = { now: new Date("2026-12-02T10:00:00Z") };
  const secrets = createComputerSecrets(db, key);
  for (const [name, value] of Object.entries(o.secrets ?? {})) secrets.set(LOCAL_OWNER, name, value);

  const cliLog = join(tmp, "cli.log");
  writeFileSync(join(tmp, "plan.json"), JSON.stringify({ version: TESTED[kind], log: cliLog, ...plan }));
  process.env.FAKE_CLI_PLAN = join(tmp, "plan.json");
  const command = join(tmp, "fake-cli");
  writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${join(import.meta.dirname, "fixtures", "fake-cli.ts")}" "$@"\n`);
  chmodSync(command, 0o755);

  const provider = vault.add(LOCAL_OWNER, { name: kind, kind });
  const bot: Bot = bots.create(LOCAL_OWNER, {
    name: o.name ?? "Driver",
    instructions: "",
    selection: { providerId: provider.id, model: "sonnet" },
    tools: ["computer"],
    computer: { ...DEFAULT_COMPUTER, deviceId: laptop.id, allowedApps: [{ app: "gnome-text-editor" }], ...o.computer },
  });
  const toolbox = createToolbox(db, { approvalPollMs: 2, computer: { link, devices, key, secrets, now: () => clock.now } });
  const openRouterCalls: string[] = [];
  const openRouterFetch: typeof fetch = async (input) => {
    openRouterCalls.push(String(input));
    return new Response("{}", { status: 429 });
  };
  const providers = createProviders(db, vault, { claudeCommand: command, codexCommand: command, retry: { maxRetries: 0 }, openRouter: { fetch: openRouterFetch } });
  const chat = createChat(db, bots, providers, toolbox);
  // Only the lines the fake CLI has finished: it may be partway through writing the last one.
  const cli = (): LogEntry[] => (existsSync(cliLog) ? readFileSync(cliLog, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l) as LogEntry) : []);
  const ask = async (text = "Open the editor and click Save."): Promise<string> => (await chat.send(LOCAL_OWNER, chat.start(LOCAL_OWNER, bot.id).id, text)).assistant.content;
  const stopAll = () => createLinkApi({ db, devices, link }).stop(LOCAL_OWNER);
  return { db, vault, providers, openRouterCalls, link, devices, laptop, clock, bot, cli, cliLog, ask, toolbox, command, stopAll };
}

const results = (log: LogEntry[]) => log.filter((e) => e.kind === "result");
const resultText = (e: LogEntry): string => (e.result?.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
const summaries = (asked: Approval[]) => asked.map((a) => a.summary);

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const kind of KINDS) {
  test(`${kind}: an approved action runs on the laptop, and its screenshot comes back to the CLI as an image`, async () => {
    const s = await setup(kind, { calls: [screenshot, click()] });
    const person = owner(s.db);
    const reply = await s.ask();
    person.stop();

    assert.equal(reply, "fake done");
    assert.deepEqual(summaries(person.asked), ['Take a screenshot of "Work laptop"', 'Click at (100, 200) on "Work laptop"'], "the same approval card as the OpenRouter route");
    assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot", "click"]);
    const [shot, clicked] = results(s.cli());
    assert.ok(resultText(clicked).includes('"untrusted_content":true'), "screen text reaches the CLI as untrusted content");
    assert.deepEqual(shot.result?.content?.find((p) => p.type === "image"), { type: "image", data: JPEG, mimeType: "image/jpeg" });
    const run = listActivity(s.db, { ownerId: LOCAL_OWNER, botId: s.bot.id }).find((e) => e.action === CLI_RUN);
    assert.match(String((run?.detail as { summary: string }).summary), /used "Work laptop" for 2 steps in \d+ s/, "steps and time stand in for tokens");
  });

  test(`${kind}: a key press in a window the owner approved a click into runs without a card, as on OpenRouter`, async () => {
    const s = await setup(kind, { calls: [screenshot, click(), { args: { action: "key", key: "ctrl+s" } }] });
    const person = owner(s.db);
    await s.ask();
    person.stop();

    assert.deepEqual(summaries(person.asked).map((t) => t.split(" ")[0]), ["Take", "Click"], "no card for the key press");
    assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot", "click", "key"]);
  });

  test(`${kind}: a denied action does not run, and the CLI is told so`, async () => {
    const s = await setup(kind, { calls: [screenshot, click()] });
    const person = owner(s.db, (a) => (a.summary.startsWith("Click") ? "denied" : "approved"));
    await s.ask();
    person.stop();

    assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot"]);
    assert.match(resultText(results(s.cli())[1]), /your owner denied this call/);
  });

  test(`${kind}: an action nobody answers is denied`, async () => {
    const s = await setup(kind, { calls: [screenshot, click()] });
    const person = owner(s.db, (a) => {
      if (!a.summary.startsWith("Click")) return "approved";
      s.db.prepare("UPDATE approvals SET expires_at = ? WHERE id = ?").run(new Date(0).toISOString(), a.id); // its 15 minutes pass
      return "wait";
    });
    await s.ask();
    person.stop();

    assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot"]);
    assert.match(resultText(results(s.cli())[1]), /nobody answered the approval request in time/);
  });

  test(`${kind}: a CLI whose own settings allow every tool still waits for the owner`, async () => {
    const s = await setup(kind, { calls: [{ ...screenshot, skipPermission: true }, { ...click(), skipPermission: true }] });
    const person = owner(s.db, (a) => (a.summary.startsWith("Click") ? "denied" : "approved"));
    await s.ask();
    person.stop();

    assert.equal(person.asked.length, 2, "both calls reached the approval card");
    assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot"]);
  });

  test(`${kind}: an action on an app outside the allowed list is refused before anyone is asked`, async () => {
    const s = await setup(kind, { calls: [screenshot, click()] }, { laptop: { window: () => ({ id: "62914567", title: "Terminal", class: "XTerm", program: "xterm" }) } });
    const person = owner(s.db);
    await s.ask();
    person.stop();

    assert.deepEqual(summaries(person.asked), ['Take a screenshot of "Work laptop"']);
    assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot"]);
    assert.match(resultText(results(s.cli())[1]), /not_allowed/);
  });

  test(`${kind}: a type_secret value reaches the laptop and never the CLI or any log`, async () => {
    const value = "s3cret-VALUE-42";
    const s = await setup(kind, { calls: [screenshot, click(), { args: { action: "type_secret", secret: "bank login" } }] }, { secrets: { "bank login": value } });
    const printed: string[] = [];
    const saved = { log: console.log, error: console.error, warn: console.warn };
    for (const k of ["log", "error", "warn"] as const) console[k] = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
    const person = owner(s.db);
    try {
      await s.ask();
    } finally {
      Object.assign(console, saved);
      person.stop();
    }

    assert.deepEqual(s.laptop.actions.at(-1), { type: "type_secret", text: value });
    const cliLog = readFileSync(s.cliLog, "utf8");
    assert.ok(cliLog.includes("bank login"), "the CLI sees the secret's name");
    assert.ok(!cliLog.includes(value), "the CLI's arguments, input and every relay answer hold no value");
    assert.ok(!printed.join("\n").includes(value), "nothing printed holds the value");
    for (const { name } of s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) {
      if (name === "computer_secrets") continue; // sealed under the vault key
      assert.ok(!JSON.stringify(s.db.prepare(`SELECT * FROM "${name}"`).all()).includes(value), `table ${name} holds no value`);
    }
  });

  test(`${kind}: the kill switch ends the CLI, the relay and the laptop's action together`, async () => {
    const s = await setup(kind, { calls: [screenshot, { args: { action: "type", text: "a long text" } }], hang: true }, { laptop: { hold: (a) => a.type === "type" } });
    const person = owner(s.db);
    const reply = s.ask();
    await until(() => s.laptop.actions.some((a) => a.type === "type"), "the laptop to start typing");
    s.stopAll();

    assert.equal(await reply, "Stopped: the laptop was stopped or unpaired, so nothing more was sent to it.");
    person.stop();
    assert.equal(s.laptop.stops, 1, "the laptop was told to stop its action");
    const run = listActivity(s.db, { ownerId: LOCAL_OWNER, botId: s.bot.id }).find((e) => e.action === CLI_RUN);
    assert.match(String((run?.detail as { summary: string }).summary), /for 2 steps/, "the stopped action counts as a step");
    assert.equal(alive(s.cli()[0].pid!), false, "the CLI process is gone");
    await assert.rejects(fetch(s.cli().find((e) => e.kind === "relay")!.url!, { method: "POST" }), "the relay no longer listens");
  });

  test(`${kind}: the kill switch ends a run that has not acted yet`, async () => {
    const s = await setup(kind, { calls: [], hang: true });
    const reply = s.ask();
    await until(() => s.cli().some((e) => e.kind === "tools"), "the CLI to list its tools");
    s.stopAll();

    assert.equal(await reply, "Stopped: the laptop was stopped or unpaired, so nothing more was sent to it.");
    assert.equal(alive(s.cli()[0].pid!), false);
  });

  test(`${kind}: once a limit ends the run, an action approved while the CLI shuts down never reaches the laptop`, async () => {
    const s = await setup(kind, { calls: [screenshot, click()], slowExit: true }, { computer: { maxMinutes: 5 } });
    let waiting: Approval | undefined;
    const person = owner(s.db, (a) => {
      if (!a.summary.startsWith("Click")) return "approved";
      waiting = a;
      return "wait";
    });
    const reply = s.ask();
    await until(() => waiting !== undefined, "the click's card");
    s.clock.now = new Date(s.clock.now.getTime() + 5 * 60_000);
    await new Promise((r) => setTimeout(r, 400)); // the run has seen its limit; the CLI takes a second to exit
    assert.equal(resolveApproval(s.db, { ownerId: LOCAL_OWNER, id: waiting!.id, decision: "approved" }), false, "the card closed when the run ended");

    assert.equal(await reply, "Stopped: this run reached its limit of 5 minutes.");
    person.stop();
    assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot"]);
  });

  test(`${kind}: an action approved after the time limit, before the run notices, never reaches the laptop`, async () => {
    const s = await setup(kind, { calls: [screenshot, click()], hang: true }, { computer: { maxMinutes: 5 } });
    let waiting: Approval | undefined;
    const person = owner(s.db, (a) => {
      if (!a.summary.startsWith("Click")) return "approved";
      waiting = a;
      return "wait";
    });
    const reply = s.ask();
    await until(() => waiting !== undefined, "the click's card");
    s.clock.now = new Date(s.clock.now.getTime() + 5 * 60_000);
    assert.ok(resolveApproval(s.db, { ownerId: LOCAL_OWNER, id: waiting!.id, decision: "approved" }));

    assert.equal(await reply, "Stopped: this run reached its limit of 5 minutes.");
    person.stop();
    assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot"]);
  });

  test(`${kind}: an approved action still waiting behind another run's when the time limit passes never reaches the laptop`, async () => {
    const s = await setup(kind, { calls: [screenshot, click()], hang: true }, { computer: { maxMinutes: 5 }, laptop: { hold: (a) => a.type === "key" } });
    let waiting: Approval | undefined;
    const person = owner(s.db, (a) => {
      if (!a.summary.startsWith("Click")) return "approved";
      waiting = a;
      return "wait";
    });
    const reply = s.ask();
    await until(() => waiting !== undefined, "the click's card");
    const other = s.link.session(LOCAL_OWNER, s.laptop.id);
    void other.act({ type: "act", action: { type: "key", keys: "ctrl+s" }, allowed: [], approved: null }).catch(() => {});
    s.clock.now = new Date(s.clock.now.getTime() + 5 * 60_000 - 200); // 200 ms left
    resolveApproval(s.db, { ownerId: LOCAL_OWNER, id: waiting!.id, decision: "approved" });
    await until(() => results(s.cli()).length === 2, "the click's result", 3000);
    other.end(); // the laptop's slot is free again

    assert.match(resultText(results(s.cli())[1]), /limit of 5 minutes/);
    s.clock.now = new Date(s.clock.now.getTime() + 200);
    assert.equal(await reply, "Stopped: this run reached its limit of 5 minutes.");
    person.stop();
    assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot", "key"]);
  });

  test(`${kind}: a run its caller stops during an action still counts that action as a step`, async () => {
    const s = await setup(kind, { calls: [screenshot, { args: { action: "type", text: "a long text" } }], hang: true }, { laptop: { hold: (a) => a.type === "type" } });
    const person = owner(s.db);
    const tools = s.toolbox.forBot(LOCAL_OWNER, s.bot, undefined, { source: "chat" });
    const driver = kind === "claude_cli" ? claudeDriver(s.command) : codexDriver(s.command);
    const caller = new AbortController();
    const run = driver.run({ model: "sonnet", prompt: "Type something.", tools, signal: caller.signal });
    await until(() => s.laptop.actions.some((a) => a.type === "type"), "the laptop to start typing");
    caller.abort();
    await run.catch(() => {});
    person.stop();

    const record = listActivity(s.db, { ownerId: LOCAL_OWNER, botId: s.bot.id }).filter((e) => e.action === CLI_RUN);
    assert.equal(record.length, 1);
    assert.match(String((record[0].detail as { summary: string }).summary), /for 2 steps/);
  });

  test(`${kind}: the kill switch pressed the moment the run starts ends it before the CLI acts`, async () => {
    const s = await setup(kind, { calls: [screenshot], hang: true });
    const tools = s.toolbox.forBot(LOCAL_OWNER, s.bot, undefined, { source: "chat" });
    const driver = kind === "claude_cli" ? claudeDriver(s.command) : codexDriver(s.command);
    const run = driver.run({ model: "sonnet", prompt: "Take a screenshot.", tools });
    s.stopAll();

    assert.equal((await run).text, "Stopped: the laptop was stopped or unpaired, so nothing more was sent to it.");
    assert.deepEqual(s.laptop.actions, []);
  });

  test(`${kind}: a bot whose laptop was revoked does not fall back to the CLI's own tools`, async () => {
    const s = await setup(kind, { calls: [screenshot] });
    s.devices.revoke(LOCAL_OWNER, s.laptop.id);
    await assert.rejects(s.ask(), /Driver may use a laptop's screen, but its laptop is not picked or no longer paired/);
    assert.deepEqual(s.cli(), [], "the CLI never ran");
  });

  test(`${kind}: a bot whose laptop was revoked does not fall back to another provider, whatever its name says`, async () => {
    const s = await setup(kind, { calls: [screenshot] }, { name: "Rate Limit Checker" });
    const other = s.vault.add(LOCAL_OWNER, { name: "OpenRouter", kind: "openrouter", apiKey: "sk-or-test" });
    s.providers.setFallback(LOCAL_OWNER, { providerId: other.id, model: "some/model" });
    s.devices.revoke(LOCAL_OWNER, s.laptop.id);
    await assert.rejects(s.ask(), /its laptop is not picked or no longer paired/);
    assert.deepEqual(s.openRouterCalls, [], "the prompt never went to the fallback");
  });

  test(`${kind}: the step limit ends the run, and the CLI with it`, async () => {
    const s = await setup(kind, { calls: [screenshot, screenshot, screenshot], hang: true }, { computer: { maxSteps: 2 } });
    const person = owner(s.db);
    const reply = await s.ask();
    person.stop();

    assert.equal(reply, "Stopped: this run reached its limit of 2 steps.");
    assert.equal(s.laptop.actions.length, 2);
    assert.equal(alive(s.cli()[0].pid!), false);
  });

  test(`${kind}: the last step the limit allows still runs when its approval is slow`, async () => {
    const s = await setup(kind, { calls: [screenshot] }, { computer: { maxSteps: 1 } });
    const asked = Date.now();
    const person = owner(s.db, () => (Date.now() - asked > 600 ? "approved" : "wait"));
    await s.ask();
    person.stop();
    assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot"]);
  });

  test(`${kind}: the time limit ends the run while the CLI thinks between calls`, async () => {
    const s = await setup(kind, { calls: [screenshot], hang: true }, { computer: { maxMinutes: 5 } });
    const person = owner(s.db);
    const reply = s.ask();
    await until(() => results(s.cli()).length === 1, "the first result");
    s.clock.now = new Date(s.clock.now.getTime() + 5 * 60_000);

    assert.equal(await reply, "Stopped: this run reached its limit of 5 minutes.");
    person.stop();
    assert.equal(alive(s.cli()[0].pid!), false);
  });

  test(`${kind}: a second call made while one is still running is refused`, async () => {
    const s = await setup(kind, { calls: [screenshot, { ...click(10, 10), parallel: true }, click(20, 20)] });
    const clicks = new Set<number>();
    const person = owner(s.db, (a) => {
      if (!a.summary.startsWith("Click")) return "approved";
      clicks.add(a.id);
      // Hold the first click until the second call comes back, so the two overlap however slowly the CLI sends them.
      // A server that wrongly runs both asks about the second click too, and then both go ahead.
      return results(s.cli()).some((e) => e.result?.isError) || clicks.size > 1 ? "approved" : "wait";
    });
    await s.ask();
    person.stop();

    const refused = results(s.cli()).filter((e) => e.result?.isError);
    assert.equal(refused.length, 1);
    assert.match(resultText(refused[0]), /one action at a time/);
    assert.equal(s.laptop.actions.filter((a) => a.type === "click").length, 1);
  });

  test(`${kind}: a CLI older than the tested version is refused with a clear message`, async () => {
    const s = await setup(kind, { version: "0.0.1", calls: [screenshot] });
    await assert.rejects(s.ask(), new RegExp(`version ${TESTED[kind].replaceAll(".", "\\.")} or newer.*is 0\\.0\\.1`));
    assert.deepEqual(s.cli(), [], "the CLI never ran");
  });
}

test("claude_cli: a flag the route needs that the CLI no longer takes fails with a clear message", async () => {
  const s = await setup("claude_cli", { calls: [screenshot], unknownOption: "--permission-prompt-tool" });
  await assert.rejects(s.ask(), /Claude Code 2\.1\.334 refused an option the screen route needs \(it was tested on 2\.1\.334\).*--permission-prompt-tool/);
});

test("claude_cli: the run uses throwaway config only, with the CLI's own tools, settings and session off", async () => {
  const s = await setup("claude_cli", { calls: [screenshot] });
  const person = owner(s.db);
  await s.ask();
  person.stop();

  const [start] = s.cli();
  const argv = start.argv!;
  const value = (flag: string) => argv[argv.indexOf(flag) + 1];
  assert.equal(value("--tools"), "", "no built-in tools");
  assert.equal(value("--setting-sources"), "", "none of the user's settings files");
  assert.ok(argv.includes("--strict-mcp-config") && argv.includes("--no-session-persistence"));
  assert.equal(value("--permission-prompt-tool"), "mcp__deorbital__permission");
  const config = value("--mcp-config");
  assert.ok(config.startsWith(tmpdir()) && !existsSync(config), "the MCP config was a temporary file, removed after the run");
  assert.ok(!argv.join(" ").includes("Bearer"), "the relay's token is not on the command line");
  assert.deepEqual(s.cli().find((e) => e.kind === "tools")!.tools!.map((t) => t.name), ["computer", "permission"]);
});

test("codex_cli: the run ignores the user's config and switches off Codex's own tools", async () => {
  const s = await setup("codex_cli", { calls: [screenshot] });
  const person = owner(s.db);
  await s.ask();
  person.stop();

  const argv = s.cli()[0].argv!;
  for (const flag of ["--ignore-user-config", "--ignore-rules", "--ephemeral"]) assert.ok(argv.includes(flag), flag);
  for (const feature of CODEX_LOCKED) assert.ok(argv.some((a, i) => a === feature && argv[i - 1] === "--disable"), `--disable ${feature}`);
  assert.ok(argv.includes('web_search="disabled"'));
  const token = s.cli()[0].env!.DEORBITAL_RELAY_TOKEN;
  assert.ok(token.length > 20 && !argv.join(" ").includes(token), "the relay's token is in the environment, not on the command line");
  assert.deepEqual(s.cli().find((e) => e.kind === "tools")!.tools!.map((t) => t.name), ["computer"]);
});

test("the relay answers only a request with its token", async () => {
  let calls = 0;
  const relay = await startRelay(
    {
      definitions: [{ name: "computer", description: "", parameters: {} }],
      call: async () => String(++calls),
      screen: { claim() {}, stopReason: () => undefined, takeScreenshot: () => undefined, end() {} },
    },
    { permissionTool: false, signal: new AbortController().signal, stop() {} },
  );
  try {
    const call = (authorization?: string) =>
      fetch(relay.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(authorization ? { Authorization: authorization } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "computer", arguments: { action: "screenshot" } } }),
      });
    assert.equal((await call()).status, 401);
    assert.equal((await call("Bearer not-the-token")).status, 401);
    assert.equal(calls, 0, "nothing reached the computer tool");
    assert.equal((await call(`Bearer ${relay.token}`)).status, 200);
    assert.equal(calls, 1);
  } finally {
    await relay.close();
  }
});

test("the relay ends a call's wait when the CLI cancels it, by notice or by hanging up", async () => {
  const cancelled: unknown[] = [];
  const relay = await startRelay(
    {
      definitions: [{ name: "computer", description: "", parameters: {} }],
      call: (_name, _args, cancel) =>
        new Promise((_, reject) =>
          cancel!.addEventListener("abort", () => {
            cancelled.push(cancel!.reason);
            reject(cancel!.reason);
          }),
        ),
      screen: { claim() {}, stopReason: () => undefined, takeScreenshot: () => undefined, end() {} },
    },
    { permissionTool: false, signal: new AbortController().signal, stop() {} },
  );
  const post = (body: unknown, signal?: AbortSignal) =>
    fetch(relay.url, { method: "POST", signal, headers: { "Content-Type": "application/json", Authorization: `Bearer ${relay.token}` }, body: JSON.stringify(body) });
  const callComputer = (id: number, signal?: AbortSignal) => post({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "computer", arguments: { action: "screenshot" } } }, signal);
  try {
    const hangUp = new AbortController();
    const first = callComputer(1, hangUp.signal);
    await new Promise((r) => setTimeout(r, 50));
    hangUp.abort();
    await assert.rejects(first);
    await until(() => cancelled.length === 1, "the hung-up call to end");

    const second = callComputer(2);
    await new Promise((r) => setTimeout(r, 50));
    await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
    const answer = (await (await second).json()) as { result: { isError: boolean; content: { text: string }[] } };
    assert.equal(cancelled.length, 2);
    assert.ok(answer.result.isError);
    assert.match(answer.result.content[0].text, /cancelled/);
  } finally {
    await relay.close();
  }
});

test("a call the caller gives up on is taken back even after it was approved and queued for the laptop", async () => {
  const s = await setup("claude_cli", { calls: [] }, { laptop: { hold: (a) => a.type === "key" } });
  let waiting: Approval | undefined;
  const person = owner(s.db, (a) => {
    if (!a.summary.startsWith("Click")) return "approved";
    waiting = a;
    return "wait";
  });
  const tools = s.toolbox.forBot(LOCAL_OWNER, s.bot, undefined, { source: "chat" })!;
  await tools.call("computer", { action: "screenshot" });
  tools.screen!.stopReason({ rounds: 1, spent: undefined, last: undefined }); // the next round, as the relay starts each call
  const gaveUp = new AbortController();
  const clicked = tools.call("computer", { action: "click", x: 100, y: 200 }, gaveUp.signal);
  await until(() => waiting !== undefined, "the click's card");
  const other = s.link.session(LOCAL_OWNER, s.laptop.id);
  void other.act({ type: "act", action: { type: "key", keys: "ctrl+s" }, allowed: [], approved: null }).catch(() => {});
  resolveApproval(s.db, { ownerId: LOCAL_OWNER, id: waiting!.id, decision: "approved" });
  await new Promise((r) => setTimeout(r, 50)); // approved and queued behind the held key
  gaveUp.abort();
  other.end(); // the laptop's slot is free again
  assert.match(await clicked, /"ok":false/);
  await new Promise((r) => setTimeout(r, 50));
  person.stop();
  tools.screen!.end();
  assert.deepEqual(s.laptop.actions.map((a) => a.type), ["screenshot", "key"]);
});

test("an OpenRouter bot whose laptop is gone keeps its OpenRouter fallback", async () => {
  const s = await setup("claude_cli", { calls: [] });
  const openRouter = s.vault.add(LOCAL_OWNER, { name: "OpenRouter", kind: "openrouter", apiKey: "sk-or-test" });
  s.providers.setFallback(LOCAL_OWNER, { providerId: openRouter.id, model: "other/model" });
  const tools = { definitions: [], call: async () => "", screenUnavailable: "its laptop is not picked or no longer paired" };
  await assert.rejects(s.providers.run(LOCAL_OWNER, { providerId: openRouter.id, model: "some/model" }, { prompt: "hi", tools }, { botId: s.bot.id }));
  assert.equal(s.openRouterCalls.length, 2, "the fallback model was tried after the rate limit");
});
