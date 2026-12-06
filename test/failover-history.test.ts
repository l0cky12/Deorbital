import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createProviders } from "../src/providers/providers.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), "deorbital-failover-"))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/**
 * A real chat on real providers. The OpenRouter `fetch` and the `claude` CLI are stand-ins that record what they
 * were sent and refuse their key when told to, the way the real ones do: a 401 with an error body, and a
 * `Invalid API key` result with a non-zero exit.
 */
function setup() {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const router = vault.add(LOCAL_OWNER, { name: "Router", kind: "openrouter", apiKey: "sk-router" });
  const claude = vault.add(LOCAL_OWNER, { name: "Claude", kind: "claude_cli" });
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });

  const refused = { router: false, claude: false };
  const routerPrompts: string[] = [];
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    if (refused.router) return new Response(JSON.stringify({ error: { message: "No auth credentials found", code: 401 } }), { status: 401 });
    routerPrompts.push(messages.map((m) => m.content).join("\n"));
    return new Response(JSON.stringify({ choices: [{ message: { content: `router answer ${routerPrompts.length}` } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const claudePath = join(tmp, "claude");
  const claudeLog = join(tmp, "claude-prompts.json");
  const claudeRefused = join(tmp, "claude-refused");
  writeFileSync(claudeLog, "[]");
  writeFileSync(
    claudePath,
    `#!/usr/bin/env node
const fs = require("fs");
let prompt = "";
process.stdin.on("data", (d) => (prompt += d)).on("end", () => {
  if (fs.existsSync(${JSON.stringify(claudeRefused)})) {
    process.stdout.write(JSON.stringify({ type: "result", is_error: true, result: "Invalid API key · Please run /login" }));
    process.exit(1);
  }
  const log = JSON.parse(fs.readFileSync(${JSON.stringify(claudeLog)}, "utf8"));
  log.push(prompt);
  fs.writeFileSync(${JSON.stringify(claudeLog)}, JSON.stringify(log));
  process.stdout.write(JSON.stringify({ type: "result", result: "claude answer " + log.length }));
});
`,
  );
  chmodSync(claudePath, 0o755);

  const providers = createProviders(db, vault, { openRouter: { fetch: fetcher }, claudeCommand: claudePath, retry: { sleep: async () => {} } });
  const chat = createChat(db, bots, providers);
  const claudePrompts = (): string[] => JSON.parse(readFileSync(claudeLog, "utf8")) as string[];
  const refuseClaude = (on: boolean): void => (on ? writeFileSync(claudeRefused, "") : rmSync(claudeRefused, { force: true }));
  return { db, bots, chat, router, claude, refused, routerPrompts, claudePrompts, refuseClaude };
}

const roles = (chat: ReturnType<typeof setup>["chat"], id: Parameters<ReturnType<typeof setup>["chat"]["messages"]>[1]) => chat.messages(LOCAL_OWNER, id).map((m) => `${m.role}: ${m.content}`);

test("a primary whose key is refused hands the whole chat to a backup on another provider, and back again", async () => {
  const s = setup();
  const bot = s.bots.create(LOCAL_OWNER, {
    name: "Helper",
    instructions: "Be brief.",
    selection: { providerId: s.router.id, model: "vendor/model" },
    backup: { providerId: s.claude.id, model: "sonnet" },
    tools: [],
  });
  const conv = s.chat.start(LOCAL_OWNER, bot.id);

  s.refused.router = true;
  const first = await s.chat.send(LOCAL_OWNER, conv.id, "my name is Sam");
  assert.equal(first.assistant.content, "claude answer 1", "the backup answered the first message");
  const second = await s.chat.send(LOCAL_OWNER, conv.id, "say hi");
  assert.equal(second.assistant.content, "claude answer 2");
  const [, toBackup] = s.claudePrompts();
  assert.ok(toBackup!.startsWith("Be brief."), "the bot's instructions reach the backup");
  assert.match(toBackup!, /User: my name is Sam\n\nAssistant: claude answer 1\n\nThe user's new message:\n\nsay hi$/, "the backup got every earlier message");

  s.refused.router = false;
  const back = await s.chat.send(LOCAL_OWNER, conv.id, "and now?");
  assert.equal(back.assistant.content, "router answer 1", "the primary answers again once its key works");
  assert.equal(s.claudePrompts().length, 2, "the backup was not asked");
  const [toPrimary] = s.routerPrompts;
  assert.match(toPrimary!, /User: my name is Sam\n\nAssistant: claude answer 1\n\nUser: say hi\n\nAssistant: claude answer 2\n\nThe user's new message:\n\nand now\?$/, "the primary got the whole chat, the backup's replies included");
  assert.equal(roles(s.chat, conv.id).length, 6);
});

test("a Claude primary whose login is refused hands the chat to an OpenRouter backup, and back again", async () => {
  const s = setup();
  const bot = s.bots.create(LOCAL_OWNER, {
    name: "Helper",
    instructions: "Be brief.",
    selection: { providerId: s.claude.id, model: "sonnet" },
    backup: { providerId: s.router.id, model: "vendor/model" },
    tools: [],
  });
  const conv = s.chat.start(LOCAL_OWNER, bot.id);

  s.refuseClaude(true);
  await s.chat.send(LOCAL_OWNER, conv.id, "my name is Sam");
  const second = await s.chat.send(LOCAL_OWNER, conv.id, "say hi");
  assert.equal(second.assistant.content, "router answer 2", "OpenRouter answered both messages");
  assert.match(s.routerPrompts[1]!, /User: my name is Sam\n\nAssistant: router answer 1\n\nThe user's new message:\n\nsay hi$/);
  assert.equal(s.claudePrompts().length, 0, "the refused CLI never answered");

  s.refuseClaude(false);
  const back = await s.chat.send(LOCAL_OWNER, conv.id, "and now?");
  assert.equal(back.assistant.content, "claude answer 1");
  assert.match(s.claudePrompts()[0]!, /User: my name is Sam\n\nAssistant: router answer 1\n\nUser: say hi\n\nAssistant: router answer 2\n\nThe user's new message:\n\nand now\?$/, "the CLI got the whole chat, the backup's replies included");
});
