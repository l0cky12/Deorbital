import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { browserMissing, launchChromium } from "./browser.ts";

// The real app on a throwaway data folder, with a bot on the stand-in ACP agent (test/fixtures/fake-acp-agent.mjs).
// "edit-file:<path>" makes the agent ask before it writes that file; its reply is "edited" or "refused with <option>".

const AGENT = join(import.meta.dirname, "fixtures", "fake-acp-agent.mjs");

async function startApp(dir: string): Promise<{ app: ChildProcess; base: string }> {
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: dir, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const base = await new Promise<string>((resolve, reject) => {
    let out = "";
    app.stdout!.on("data", (d) => {
      out += d;
      const m = /running at (http:\/\/[^\s]+)/.exec(out);
      if (m) resolve(m[1]!);
    });
    app.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
  });
  return { app, base };
}

test("a chat with a bot on an ACP tool shows a card for its edit: Approve writes the file, Deny leaves it, and the panel's switch refuses with no card", { skip: browserMissing(), timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-acp-approvals-app-"));
  const seed = openDb(join(dir, "app.db"));
  const vault = createVault(seed, loadMasterKey(join(dir, "vault.key")));
  const provider = vault.add(LOCAL_OWNER, { name: "Fake agent", kind: "acp", acp: { command: process.execPath, args: [AGENT], keyEnv: null } });
  const bot = createBots(seed, vault, { workspacesRoot: join(dir, "workspaces") }).create(LOCAL_OWNER, {
    name: "Editor",
    instructions: "Edit what you are asked to.",
    selection: { providerId: provider.id, model: "fast-1" },
    tools: [],
  });
  seed.close();
  const file = join(bot.workspacePath, "notes.txt");
  const { app, base } = await startApp(dir);
  try {
    const rules = async () => ((await (await fetch(`${base}/api/bots/${bot.id}/rules`)).json()) as { tool: string; rule: string | null }[]).find((r) => r.tool === "acp")!.rule;
    const pending = async () => ((await (await fetch(`${base}/api/bots/${bot.id}/approvals`)).json()) as unknown[]).length;
    const browser = await launchChromium();
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${base}/?bot=${bot.id}`);
      await page.waitForFunction(() => !(document.querySelector("#input") as HTMLTextAreaElement).disabled);

      let replies = 0;
      const ask = async (): Promise<void> => {
        await page.locator("#input").fill(`edit-file:${file}`);
        await page.locator("#send").click();
      };
      const reply = async (): Promise<string> => {
        replies++;
        await page.waitForFunction((n) => document.querySelectorAll(".msg.assistant:not(.live) .body").length >= n, replies, { timeout: 30_000 });
        return (await page.locator(".msg.assistant:not(.live) .body").last().textContent())!.trim();
      };
      const card = page.locator(".approval", { hasText: `Edit ${file}` });

      await ask();
      await card.waitFor();
      assert.match((await card.textContent())!, /is waiting for your approval to use acp/);
      await card.getByRole("button", { name: "Approve" }).click();
      assert.equal(await reply(), "edited");
      assert.equal(existsSync(file), true, "Approve let the tool write the file in the bot's workspace");

      rmSync(file);
      await ask();
      await card.waitFor();
      await card.getByRole("button", { name: "Deny" }).click();
      assert.equal(await reply(), "refused with no");
      assert.equal(existsSync(file), false, "Deny left the file unwritten");

      await page.locator("#bots .bot-open").first().click();
      await page.locator('.prow[data-open="tools"]').click();
      await page.waitForFunction(() => !(document.querySelector("#panel-acp") as HTMLInputElement).disabled);
      assert.equal(await page.locator("#panel-acp").isChecked(), true, "on by default");
      await page.locator("#panel-acp").uncheck();
      await page.locator("#panel-save").click();
      await page.waitForFunction(() => document.querySelector("#panel-status")?.textContent === "Saved.");
      assert.equal(await rules(), "block");

      await ask();
      assert.equal(await reply(), "refused with no");
      assert.equal(await pending(), 0, "no card was made");
      assert.equal(existsSync(file), false);

      await page.reload();
      await page.locator("#bots .bot-open").first().click();
      await page.locator('.prow[data-open="tools"]').click();
      await page.waitForFunction(() => !(document.querySelector("#panel-acp") as HTMLInputElement).disabled);
      assert.equal(await page.locator("#panel-acp").isChecked(), false, "still off after a reload");
      await page.locator("#panel-acp").check();
      await page.locator("#panel-save").click();
      await page.waitForFunction(() => document.querySelector("#panel-status")?.textContent === "Saved.");
      assert.equal(await rules(), null, "on again clears the rule");

      const stale = await context.newPage();
      stale.on("pageerror", (e) => errors.push(e.message));
      await stale.goto(`${base}/?bot=${bot.id}`);
      await stale.locator("#bots .bot-open").first().click();
      await stale.locator('.prow[data-open="tools"]').click();
      await stale.waitForFunction(() => !(document.querySelector("#panel-acp") as HTMLInputElement).disabled);
      await page.locator('#panel-tools input[value="http_request"]').uncheck();
      await page.locator("#panel-save").click();
      await page.waitForFunction(() => document.querySelector("#panel-status")?.textContent === "Saved.");
      await stale.locator('#panel-tools input[value="mcp"]').uncheck();
      await stale.locator("#panel-acp").uncheck();
      await stale.locator("#panel-save").click();
      await stale.waitForFunction(() => /changed somewhere else/.test(document.querySelector("#panel-status")?.textContent ?? ""));
      assert.match((await stale.locator("#panel-status").textContent())!, /^The ACP switch was saved, but your other changes were not: /, "a save that half worked says which half");
      assert.equal(await rules(), "block");
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  } finally {
    app.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
