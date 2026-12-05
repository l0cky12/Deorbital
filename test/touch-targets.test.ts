import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserMissing, launchChromium } from "./browser.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

// On a phone (under 720px) every button, text field and select on a Settings page is at least 44px tall. This runs in the
// headless Chromium that test/browser.ts launches.

/** Starts the app on a throwaway data directory and returns where it listens. */
async function startApp(tmp: string, env: Record<string, string> = {}): Promise<{ app: ChildProcess; base: string }> {
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0", ...env },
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

const SECTIONS = ["appearance", "providers", "fallback", "servers", "memories", "about"];
const MIN = 44;

test("on a phone every control in Settings is at least 44px tall", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-touch-"));
  const db = openDb(join(tmp, "app.db"));
  createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "OpenRouter", kind: "openrouter", apiKey: "test-key" });
  db.close();
  const { app, base } = await startApp(tmp);
  try {
    const browser = await launchChromium();
    try {
      const page = await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage();
      const short: string[] = [];
      const tooShort = (where: string) =>
        page.evaluate(
          ([min, at]: [number, string]) =>
            [...document.querySelectorAll("button, select, input")]
              .filter((e) => !(e instanceof HTMLInputElement && ["checkbox", "radio", "hidden"].includes(e.type)))
              .filter((e) => (e as HTMLElement).offsetParent !== null && e.getBoundingClientRect().width > 1)
              .filter((e) => e.getBoundingClientRect().height < min - 0.5)
              .map((e) => `${at}: <${e.tagName.toLowerCase()}> "${(e.textContent || (e as HTMLInputElement).placeholder || e.id).trim().slice(0, 30)}" is ${Math.round(e.getBoundingClientRect().height)}px`),
          [MIN, where] as [number, string],
        );
      for (const slug of SECTIONS) {
        await page.goto(`${base}/settings#/settings/${slug}`);
        await page.waitForTimeout(400);
        short.push(...(await tooShort(slug)));
      }
      await page.goto(`${base}/settings#/settings/providers`);
      await page.locator("#provider-add-open").click();
      for (const type of ["openrouter", "claude_cli"]) {
        await page.locator("#provider-kind").selectOption(type);
        short.push(...(await tooShort(`the Add provider dialog (${type})`)));
      }
      assert.deepEqual(short, []);
    } finally {
      await browser.close();
    }
  } finally {
    app.kill("SIGKILL");
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("on a phone every control in the model picker is at least 44px tall, the Effort select too", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-touch-picker-"));
  const codex = join(tmp, "codex");
  copyFileSync(join(import.meta.dirname, "fixtures", "codex-models.json"), join(tmp, "models.json"));
  writeFileSync(codex, `#!/bin/sh\n[ "$1" = "debug" ] && cat "${join(tmp, "models.json")}" || echo "codex-cli 0.173.0"\n`);
  chmodSync(codex, 0o755);
  const db = openDb(join(tmp, "app.db"));
  createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "codex", kind: "codex_cli" });
  db.close();
  const { app, base } = await startApp(tmp, { DEORBITAL_CODEX_COMMAND: codex });
  try {
    const providers = (await (await fetch(`${base}/api/providers`)).json()) as { id: string }[];
    const made = await fetch(`${base}/api/bots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Coder", instructions: "Code.", providerId: providers[0]!.id, model: "gpt-6.2-sol", tools: [], skills: [] }),
    });
    assert.equal(made.status, 201);
    const browser = await launchChromium();
    try {
      const page = await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage();
      await page.goto(base);
      await page.locator("#model-trigger").click();
      await page.locator("#mp-effort").waitFor();
      const short = await page.evaluate(
        (min) =>
          [...document.querySelectorAll("#model-picker .mp-tab, #model-picker .mp-row, #model-picker input, #model-picker button, #model-picker select, #model-picker a")]
            .filter((e) => e.getBoundingClientRect().width > 1 && e.getBoundingClientRect().height < min - 0.5)
            .map((e) => `<${e.tagName.toLowerCase()} class="${e.className}"> is ${Math.round(e.getBoundingClientRect().height)}px`),
        MIN,
      );
      assert.deepEqual(short, []);
    } finally {
      await browser.close();
    }
  } finally {
    app.kill("SIGKILL");
    rmSync(tmp, { recursive: true, force: true });
  }
});
