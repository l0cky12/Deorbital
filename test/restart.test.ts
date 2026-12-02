import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setRule } from "../src/approvals/approvals.ts";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

// The whole app, started the way `npm start` starts it, against a fake OpenRouter on localhost.

let tmp: string;
let fake: Server;
let fakeUrl: string;
let apps: ChildProcess[];

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-restart-"));
  apps = [];
  // Every completion asks for one workspace_files call, so a run always stops at the approval.
  fake = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const message = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "workspace_files", arguments: '{"op":"list"}' } }] };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } }));
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const app of apps) if (app.exitCode === null && app.signalCode === null) app.kill("SIGKILL");
  fake.closeAllConnections();
  await new Promise((resolve) => fake.close(resolve));
  rmSync(tmp, { recursive: true, force: true });
});

/** A bot on the fake OpenRouter that must ask before it lists its files. */
function seed(): Bot {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const provider = vault.add(LOCAL_OWNER, { name: "OpenRouter", kind: "openrouter", apiKey: "test-key" });
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const bot = bots.create(LOCAL_OWNER, { name: "Builder", instructions: "Be brief.", selection: { providerId: provider.id, model: "m" }, tools: ["workspace_files"] });
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "workspace_files", rule: "approval" });
  db.close();
  return bot;
}

/** Start the app on a free port. Resolves with its address once it listens. */
async function start(): Promise<string> {
  const app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0", DEORBITAL_OPENROUTER_URL: fakeUrl },
    stdio: ["ignore", "pipe", "inherit"],
  });
  apps.push(app);
  return new Promise((resolve, reject) => {
    let out = "";
    app.stdout!.on("data", (d) => {
      out += d;
      const m = /running at (http:\/\/[^\s]+)/.exec(out);
      if (m) resolve(m[1]!);
    });
    app.on("exit", (code) => reject(new Error(`the app exited (${code}) before it listened: ${out}`)));
  });
}

async function until<T>(what: string, check: () => Promise<T | undefined>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

type Note = { key: string; kind: string };
const notes = async (base: string): Promise<Note[]> => (await fetch(`${base}/api/notifications`)).json() as Promise<Note[]>;
const answer = (base: string, id: string) =>
  fetch(`${base}/api/approvals/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "approved" }) });

test("a restart clears the approval requests of the runs it cut off, so the bell lists none and none can be answered", { timeout: 60_000 }, async () => {
  const bot = seed();
  const first = await start();
  const chat = (await (await fetch(`${first}/api/bots/${bot.id}/conversations`, { method: "POST" })).json()) as { id: string };
  fetch(`${first}/api/conversations/${chat.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "List your files." }) }).catch(() => {});

  const stale = await until("the approval request", async () => (await notes(first)).find((n) => n.kind === "needs_approval"));
  const killed = apps[0]!;
  killed.kill("SIGKILL");
  await new Promise((resolve) => killed.once("exit", resolve));

  const second = await start();
  assert.deepEqual((await notes(second)).filter((n) => n.kind === "needs_approval"), [], "nothing waits on the old request any more");
  const late = await answer(second, stale.key.split(":")[1]!);
  assert.equal(late.status, 409, "approving it would do nothing, so the app refuses it");
});
