import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TOOLS } from "../src/bots/tools.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { browserMissing, launchChromium } from "./browser.ts";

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

test("in the panel, switching a tool off and pressing Save stores the scope, it is still off after a reload, and a stale tab is refused", { skip: browserMissing(), timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-panel-tools-app-"));
  const seed = openDb(join(dir, "app.db"));
  createVault(seed, loadMasterKey(join(dir, "vault.key"))).add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  seed.close();
  const { app, base } = await startApp(dir);
  try {
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as any };
    };
    const providerId = (await call("GET", "/api/providers")).json[0].id as string;
    const bot = (await call("POST", "/api/bots", { name: "Scout", instructions: "", providerId, model: "sonnet", tools: [] })).json;
    assert.equal(bot.toolScope, null);

    const browser = await launchChromium();
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      const stale = await context.newPage();
      const errors: string[] = [];
      for (const p of [page, stale]) p.on("pageerror", (e) => errors.push(e.message));
      const openTools = async (p: typeof page) => {
        await p.goto(base);
        await p.locator("#bots .bot-open").first().click();
        await p.locator('.prow[data-open="tools"]').click();
        await p.locator("#panel-tools input").first().waitFor();
      };
      await openTools(page);
      await openTools(stale);
      assert.equal(await page.locator("#panel-tools input:checked").count(), TOOLS.length, "a bot with no scope shows every switch on");
      assert.equal(await page.locator("#panel-save").isHidden(), true, "and has nothing to save");

      await page.locator('#panel-tools input[value="http_request"]').uncheck();
      await page.locator("#panel-save").click();
      await page.waitForFunction(() => document.querySelector("#panel-status")?.textContent === "Saved.");
      const saved = (await call("GET", `/api/bots/${bot.id}`)).json.toolScope as string[];
      assert.equal(saved.length, TOOLS.length - 1);
      assert.ok(!saved.includes("http_request"));

      await page.reload();
      await page.locator("#bots .bot-open").first().click();
      await page.locator('.prow[data-open="tools"]').click();
      await page.locator("#panel-tools input").first().waitFor();
      assert.equal(await page.locator('#panel-tools input[value="http_request"]').isChecked(), false, "still off after a reload");
      assert.equal(await page.locator("#panel-tools input:checked").count(), TOOLS.length - 1);

      await stale.locator('#panel-tools input[value="mcp"]').uncheck();
      await stale.locator("#panel-save").click();
      await stale.waitForFunction(() => /changed somewhere else/.test(document.querySelector("#panel-status")?.textContent ?? ""));
      assert.deepEqual((await call("GET", `/api/bots/${bot.id}`)).json.toolScope, saved, "the stale save did not undo the first one");
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  } finally {
    app.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
