import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserMissing, launchChromium } from "./browser.ts";

// Settings > Providers: the list holds the default provider select and shows each provider's kind and default model, and a
// provider's page shows its status, connection and bots, turns it on or off, saves a default model and hides a model, with
// each save's message under the card that made it. Runs in the headless Chromium that test/browser.ts launches, with
// OpenRouter stubbed on a local port and the Claude command a script that prints a version.

const KEY = "sk-or-v1-PAGE-TEST-KEY-0123456789abcdef";
const FIRST_MODEL = "~google/gemini-hydrogen-latest";
const STEP = "stepfun/step-5";
const LONG = "anthropic/claude-3-5-sonnet-20241022-extended-thinking-preview-latest";

test("the Providers list and a provider's page: turn on or off, default model, hide a model, and the list shows the default", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-providers-page-"));
  const stub: Server = createServer((req, res) => {
    if (req.url === "/key") res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { label: "ok" } }));
    else if (req.url === "/models") res.writeHead(200, { "Content-Type": "application/json" }).end(readFileSync(join(import.meta.dirname, "fixtures", "openrouter-models.json"), "utf8"));
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const claude = join(tmp, "claude");
  writeFileSync(claude, '#!/bin/sh\n[ "$1" = "--version" ] && echo "2.1.336 (Claude Code)"\nexit 0\n');
  chmodSync(claude, 0o755);
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, DEORBITAL_CLAUDE_COMMAND: claude, DEORBITAL_CODEX_COMMAND: join(tmp, "no-such-codex"), HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_OPENROUTER_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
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
    for (const name of ["main", "spare"]) {
      const res = await fetch(`${base}/api/providers`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ name, kind: "openrouter", apiKey: KEY }) });
      assert.equal(res.status, 201, await res.text());
    }

    const added = await fetch(`${base}/api/providers`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ name: "claude", kind: "claude_cli" }) });
    assert.equal(added.status, 201, await added.text());

    const codex = await fetch(`${base}/api/providers`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ name: "codex", kind: "codex_cli" }) });
    const codexBody = await codex.text();
    assert.equal(codex.status, 201, codexBody);
    const codexId = (JSON.parse(codexBody) as { id: string }).id;
    const off = await fetch(`${base}/api/providers/${codexId}`, { method: "PUT", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ enabled: false }) });
    assert.equal(off.status, 200, await off.text());

    const browser = await launchChromium();
    try {
      const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
      const page = await context.newPage();
      await page.goto(`${base}/settings#/settings/providers`);
      const row = (name: string) => page.locator(".prov-row", { hasText: name });
      await row("spare").waitFor();
      assert.equal(await row("spare").locator("code").count(), 0, "no default model is set, so the row shows none");
      assert.match(await row("spare").innerText(), /^spare\s+OpenRouter · Not used by any bot/, "a row names the kind and who uses it");

      // The default provider is a select at the top of the list. Changing it moves the Default tag, and the message sits under the select.
      const defaultSelect = page.locator("#default-provider");
      assert.equal(await defaultSelect.locator("option:checked").innerText(), "main", "the first provider added is the default");
      assert.equal(await row("main").locator(".badge", { hasText: "Default" }).count(), 1);
      await defaultSelect.selectOption({ label: "spare" });
      await page.locator("#default-provider-status", { hasText: "New bots start on spare." }).waitFor();
      assert.equal(await row("spare").locator(".badge", { hasText: "Default" }).count(), 1);
      assert.equal(await row("main").locator(".badge", { hasText: "Default" }).count(), 0, "the tag left the old default");
      await defaultSelect.selectOption({ label: "main" });
      await page.locator("#default-provider-status", { hasText: "New bots start on main." }).waitFor();

      // The default provider's page says so on its meta line, and its switch has a link back to where the default is chosen.
      await row("main").click();
      await page.locator("#provider-title", { hasText: "main" }).waitFor();
      assert.equal(await page.locator("#provider-meta").innerText(), "Default · OpenRouter · Not used by any bot");
      assert.equal(await page.locator("#enabled-help a").getAttribute("href"), "#/settings/providers");
      await page.locator(".back-row").click();
      await row("spare").waitFor();

      // Open the second provider: its page has the head, a General card and a Models card.
      await row("spare").click();
      await page.locator("#provider-page").waitFor();
      assert.equal(await page.locator("#provider-title").innerText(), "spare");
      assert.equal(await page.locator("#provider-meta").innerText(), "OpenRouter · Not used by any bot");
      assert.equal(await page.locator("#conn-key").isVisible(), true, "OpenRouter shows its saved key");
      assert.equal(await page.locator("#conn-cli").isVisible(), false, "and no command-line row");
      assert.equal(await page.locator("#provider-users").isVisible(), false, "the header says no bot uses it, so the Used by card is not drawn");
      assert.equal(await page.locator("#provider-default").count(), 0, "the default is chosen on the list, not here");
      await page.locator(".model-row").first().waitFor();
      assert.equal(await page.locator(".model-row").count(), 3);

      // Turned on: off puts it in the Off group, and the message sits under the General card.
      const enabled = page.locator("#provider-enabled");
      await enabled.click();
      await page.locator("#provider-page-status", { hasText: "spare is off." }).waitFor();
      assert.equal(await page.locator("#models-status").innerText(), "", "the General message is not in the Models card's place");
      await enabled.click();
      await page.locator("#provider-page-status", { hasText: "spare is on." }).waitFor();

      // Default model: it saves, and its message sits under the Models card, below the card and not above it.
      await page.locator("#default-model").selectOption(STEP);
      const modelsStatus = page.locator("#models-status");
      await modelsStatus.getByText(`New bots on spare start with ${STEP}.`).waitFor();
      const [card, status] = await Promise.all([page.locator('[aria-labelledby="models-label"].card').boundingBox(), modelsStatus.boundingBox()]);
      assert.ok(status!.y >= card!.y + card!.height - 1, "the Models message is under the Models card");

      // Model rows show the name, keep the id in the tooltip, and are at least 40px tall.
      const first = page.locator(".model-row").first();
      assert.equal(await first.getAttribute("title"), FIRST_MODEL);
      assert.equal(await page.locator(".model-row code").count(), 0, "the id is in the tooltip, not on the row");
      assert.ok((await first.boundingBox())!.height >= 40);

      // Hide one model: the count drops, and the Default model select keeps the saved default.
      await page.locator(`input[role=switch][data-model="${FIRST_MODEL}"]`).click();
      await page.locator("#models-count", { hasText: "2 of 3 models show" }).waitFor();
      assert.equal(await page.locator("#default-model").inputValue(), STEP);

      // The list shows the default model id on that provider's row only.
      await page.locator(".back-row").click();
      await row("spare").waitFor();
      assert.equal(await row("spare").locator("code").innerText(), STEP);
      assert.equal(await row("main").locator("code").count(), 0);

      // Clearing the default takes it off the row again.
      await row("spare").click();
      await page.locator(".model-row").first().waitFor();
      await page.locator("#default-model").selectOption("");
      await modelsStatus.getByText("spare has no default model.").waitFor();
      await page.locator(".back-row").click();
      await row("spare").waitFor();
      assert.equal(await row("spare").locator("code").count(), 0);

      // A command-line provider shows its login and the version the tool reports, and Check again asks the tool once more.
      await row("claude").click();
      await page.locator("#provider-page").waitFor();
      assert.equal(await page.locator("#provider-meta").innerText(), "Claude CLI · Used by 1 bot", "the starter bot made with the first command-line provider uses it");
      assert.equal(await page.locator("#conn-key").isVisible(), false);
      assert.equal(await page.locator("#conn-cli").isVisible(), true);
      await page.locator("#conn-cli-badge", { hasText: "2.1.336 (Claude Code)" }).waitFor();
      assert.equal(await page.locator("#provider-users").isVisible(), true, "the starter bot uses it, so the card is drawn");
      await page.locator("#conn-check").click();
      await page.locator("#conn-cli-badge", { hasText: "2.1.336 (Claude Code)" }).waitFor();
      await page.locator(".back-row").click();
      await row("spare").waitFor();

      // A tool that is not installed says so, in the badge and in the words. An off provider offered as the default says it will turn on, and says so again once it has.
      await row("codex").click();
      await page.locator("#conn-cli-help", { hasText: "Not installed on this machine" }).waitFor();
      assert.equal(await page.locator("#conn-cli-badge").innerText(), "Not installed");
      assert.equal(await page.locator("#provider-meta").innerText(), "Off · Codex CLI · Not used by any bot");
      await page.locator(".back-row").click();
      await row("spare").waitFor();
      assert.equal(await page.locator("#default-provider option", { hasText: "codex (off, will turn on)" }).count(), 1);
      await page.locator("#default-provider").selectOption({ label: "codex (off, will turn on)" });
      await page.locator("#default-provider-status", { hasText: "New bots start on codex. It is turned on." }).waitFor();
      await page.locator("#default-provider").selectOption({ label: "main" });
      await page.locator("#default-provider-status", { hasText: "New bots start on main." }).waitFor();

      // A long default model id wraps inside its row instead of widening the page on a phone.
      await page.setViewportSize({ width: 390, height: 800 });
      await fetch(`${base}/api/providers`).then((r) => r.json()).then(async (all: { id: string; name: string }[]) =>
        fetch(`${base}/api/providers/${all.find((p) => p.name === "spare")!.id}/default-model`, { method: "PUT", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ model: LONG }) }));
      await page.reload();
      await row("spare").locator("code").waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "a long model id does not widen the list");

      // Under 720px a model row is 44px, and the buttons in the Models card wrap rather than run off the page.
      await page.setViewportSize({ width: 390, height: 800 });
      await row("spare").click();
      await page.locator(".model-row").first().waitFor();
      assert.ok((await page.locator(".model-row").first().boundingBox())!.height >= 44 - 0.5);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "no sideways scroll");
      assert.ok((await page.locator("#general-label + .card .set-name").first().boundingBox())!.width > 150, "the General words keep their room beside the switch");
    } finally {
      await browser.close();
    }
  } finally {
    app.kill("SIGKILL");
    stub.closeAllConnections();
    await new Promise((r) => stub.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});
