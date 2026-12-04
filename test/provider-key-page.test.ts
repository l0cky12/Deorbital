import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserMissing, launchChromium } from "./browser.ts";

// A provider's page, Connection card: add, replace and remove an API key on OpenRouter, Claude and Codex. Every provider
// service is a stub on a local port that accepts a key with GOOD in it. The page may say whether a key is set and its last
// four characters, and never the key itself.

const OPENROUTER_KEY = "sk-or-v1-GOOD-OPENROUTER-0123456789abcdef";
const OPENROUTER_NEW = "sk-or-v1-GOOD-OPENROUTER-SECOND-9876543210wxyz";
const CLAUDE = ["sk-ant-api03-GOOD-CLAUDE-FIRST-0123456789wxyz", "sk-ant-api03-GOOD-CLAUDE-SECOND-9876543210abcd"];
const CLAUDE_REFUSED = "sk-ant-api03-REFUSED-CLAUDE-0123456789zzzz";
const CODEX = "sk-proj-GOOD-CODEX-0123456789klmn";
const ALL_KEYS = [OPENROUTER_KEY, OPENROUTER_NEW, ...CLAUDE, CLAUDE_REFUSED, CODEX];

test("a provider's page adds, replaces and removes an API key for OpenRouter, Claude and Codex, and never shows the key", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-key-page-"));
  const checks: string[] = [];
  const stub: Server = createServer((req, res) => {
    const key = (req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /, "")) as string | undefined;
    const good = typeof key === "string" && key.includes("GOOD");
    const json = (status: number, body: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/key" || req.url?.startsWith("/v1/models")) {
      checks.push(`${req.url} ${key}`);
      good ? json(200, { data: [] }) : json(401, { error: { message: "no" } });
    } else if (req.url === "/models") json(200, JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "openrouter-models.json"), "utf8")));
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  const cli = join(tmp, "cli");
  writeFileSync(cli, '#!/bin/sh\n[ "$1" = "--version" ] && echo "1.0.0"\nexit 0\n');
  chmodSync(cli, 0o755);
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, DEORBITAL_CLAUDE_COMMAND: cli, DEORBITAL_CODEX_COMMAND: cli, DEORBITAL_OPENROUTER_URL: stubUrl, DEORBITAL_ANTHROPIC_URL: stubUrl, DEORBITAL_OPENAI_URL: stubUrl, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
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
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, { method, headers: { "Content-Type": "application/json", Origin: base }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, text: await res.text() };
    };
    for (const [name, kind] of [["main", "openrouter"], ["claude", "claude_cli"], ["codex", "codex_cli"]] as const) {
      const made = await call("POST", "/api/providers", kind === "openrouter" ? { name, kind, apiKey: OPENROUTER_KEY } : { name, kind });
      assert.equal(made.status, 201, made.text);
    }
    const state = async (name: string) => {
      const p = JSON.parse((await call("GET", "/api/providers")).text).find((v: { name: string }) => v.name === name) as { hasKey: boolean; keyLast4: string | null };
      return { hasKey: p.hasKey, keyLast4: p.keyLast4 };
    };

    const browser = await launchChromium();
    try {
      const page = await (await browser.newContext({ viewport: { width: 1000, height: 900 } })).newPage();
      const open = async (name: string) => {
        await page.goto(`${base}/settings#/settings/providers`);
        await page.locator(".prov-row", { hasText: name }).click();
        await page.locator("#provider-title", { hasText: name }).waitFor();
      };
      const status = page.locator("#conn-key-status");
      const keyOnScreen = async () => page.evaluate((keys) => keys.some((k) => document.body.innerText.includes(k) || [...document.querySelectorAll("input")].some((i) => i.value.includes(k))), ALL_KEYS);

      // Claude with no key: an Add key field, and the login on the machine is what it uses.
      await open("claude");
      assert.equal(await page.locator("#conn-key").isVisible(), false);
      assert.equal(await page.locator("#conn-key-save").innerText(), "Add key");
      assert.equal(await page.locator("#conn-key-cancel").isVisible(), false);
      assert.match(await page.locator("#conn-cli-help").innerText(), /Uses the login already on this machine, unless you add a key/);

      // A key of the wrong shape and a key the provider refuses are not stored. The message sits under the Connection card.
      await page.fill("#conn-key-input", "not a key");
      await page.click("#conn-key-save");
      await page.locator("#conn-key-status", { hasText: "does not look like an Anthropic API key" }).waitFor();
      await page.fill("#conn-key-input", CLAUDE_REFUSED);
      await page.click("#conn-key-save");
      await page.locator("#conn-key-status", { hasText: "Anthropic did not accept this key (401)" }).waitFor();
      assert.deepEqual(await state("claude"), { hasKey: false, keyLast4: null });
      assert.equal(await page.locator("#conn-key-input").inputValue(), CLAUDE_REFUSED, "a refused key stays in the field to fix");

      // A good key is stored: the field goes away, the row says it is saved with the last four, and the key is nowhere on screen.
      await page.fill("#conn-key-input", CLAUDE[0]!);
      await page.click("#conn-key-save");
      await status.getByText("Added a key for claude.").waitFor();
      assert.equal(await page.locator("#conn-key-badge").innerText(), "Saved · ends in wxyz");
      assert.equal(await page.locator("#conn-key-form").isVisible(), false);
      assert.match(await page.locator("#conn-cli-help").innerText(), /Runs with the stored key above/);
      assert.deepEqual(await state("claude"), { hasKey: true, keyLast4: "wxyz" });
      assert.equal(await keyOnScreen(), false, "the key is not on the page");

      // Replace opens an empty field, Cancel closes it, and a new key replaces the old one.
      await page.click("#conn-key-replace");
      assert.equal(await page.locator("#conn-key-input").inputValue(), "");
      assert.equal(await page.evaluate(() => document.activeElement?.id), "conn-key-input");
      await page.click("#conn-key-cancel");
      assert.equal(await page.locator("#conn-key-form").isVisible(), false);
      await page.click("#conn-key-replace");
      await page.fill("#conn-key-input", CLAUDE[1]!);
      await page.click("#conn-key-save");
      await status.getByText("Replaced the key for claude.").waitFor();
      assert.equal(await page.locator("#conn-key-badge").innerText(), "Saved · ends in abcd");
      assert.equal(await keyOnScreen(), false);

      // Remove asks twice, keeps the provider, and puts the machine login back.
      await page.click("#conn-key-remove");
      assert.equal(await page.locator("#conn-key-remove").innerText(), "Click again to remove the key");
      assert.deepEqual(await state("claude"), { hasKey: true, keyLast4: "abcd" }, "one click removes nothing");
      await page.click("#conn-key-remove");
      await status.getByText("Removed the key from claude. It uses the login on this machine again.").waitFor();
      assert.deepEqual(await state("claude"), { hasKey: false, keyLast4: null });
      assert.equal(await page.locator("#conn-key").isVisible(), false);
      assert.equal(await page.locator("#conn-key-save").innerText(), "Add key");

      // Codex takes a key the same way.
      await open("codex");
      await page.fill("#conn-key-input", CODEX);
      await page.click("#conn-key-save");
      await status.getByText("Added a key for codex.").waitFor();
      assert.equal(await page.locator("#conn-key-badge").innerText(), "Saved · ends in klmn");

      // OpenRouter shows the key it has. Removing it keeps the provider and says bots cannot run; a new key brings it back.
      await open("main");
      assert.equal(await page.locator("#conn-key-badge").innerText(), "Saved · ends in cdef");
      await page.click("#conn-key-remove");
      await page.click("#conn-key-remove");
      await status.getByText("Removed the key from main. Bots on it cannot run until you add one.").waitFor();
      assert.deepEqual(await state("main"), { hasKey: false, keyLast4: null });
      assert.match(await page.locator("#conn-key-form-help").innerText(), /Bots on main cannot run until you add one/);
      await page.fill("#conn-key-input", OPENROUTER_NEW);
      await page.click("#conn-key-save");
      await status.getByText("Added a key for main.").waitFor();
      assert.equal(await page.locator("#conn-key-badge").innerText(), "Saved · ends in wxyz");

      // Opening another provider's page does not carry a half-typed key or an open field over.
      await page.click("#conn-key-replace");
      assert.doesNotMatch(await page.locator("#conn-key-form-help").innerText(), /cannot run/, "a provider that has a key is not told it needs one");
      await page.fill("#conn-key-input", "half-typed");
      await open("claude");
      assert.equal(await page.locator("#conn-key-input").inputValue(), "");
      assert.equal(await keyOnScreen(), false);

      // On a phone the new controls are at least 44px tall and the page does not scroll sideways.
      await page.setViewportSize({ width: 390, height: 800 });
      await open("main");
      await page.click("#conn-key-replace");
      const short = await page.evaluate(() =>
        [...document.querySelectorAll("#provider-page button, #provider-page input")]
          .filter((e) => (e as HTMLElement).offsetParent !== null && !["checkbox"].includes((e as HTMLInputElement).type))
          .filter((e) => e.getBoundingClientRect().height < 43.5)
          .map((e) => `${e.id || e.textContent}: ${Math.round(e.getBoundingClientRect().height)}px`),
      );
      assert.deepEqual(short, []);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll");
    } finally {
      await browser.close();
    }
    assert.ok(checks.length >= 5, "the keys were checked with their providers");
  } finally {
    app.kill();
    await new Promise<void>((r) => stub.close(() => r()));
    stub.closeAllConnections();
    rmSync(tmp, { recursive: true, force: true });
  }
});
