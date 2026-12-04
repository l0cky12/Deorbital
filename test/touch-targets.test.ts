import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

// On a phone (under 720px) every button, text field and select on a Settings page is at least 44px tall. This needs a headless
// browser, which the repo does not install: it uses `playwright-core` and Chromium from the verify-deorbital cache and skips
// when they are missing. Run `.cursor/skills/verify-deorbital/scripts/setup-tools.sh` once to get them.

const TOOLS = join(homedir(), ".cache", "verify-deorbital", "tools", "node_modules", "playwright-core", "index.mjs");
const SHELLS = join(homedir(), ".cache", "ms-playwright");
const shell = existsSync(SHELLS)
  ? readdirSync(SHELLS).filter((d) => d.startsWith("chromium_headless_shell-")).sort().map((d) => join(SHELLS, d, "chrome-headless-shell-linux64", "chrome-headless-shell")).filter(existsSync).at(-1)
  : undefined;
const SECTIONS = ["appearance", "providers", "fallback", "servers"];
const MIN = 44;

test("on a phone every control in Settings is at least 44px tall", { skip: !existsSync(TOOLS) || !shell, timeout: 120_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-touch-"));
  const db = openDb(join(tmp, "app.db"));
  createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "OpenRouter", kind: "openrouter", apiKey: "test-key" });
  db.close();
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const base = await new Promise<string>((resolve, reject) => {
      let out = "";
      app.stdout!.on("data", (d) => {
        out += d;
        const m = /running at (http:\/\/[^\s]+)/.exec(out);
        if (m) resolve(m[1]!);
      });
      app.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
    });
    const { chromium } = (await import(TOOLS)) as { chromium: { launch(o: object): Promise<any> } };
    const browser = await chromium.launch({ executablePath: shell });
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
