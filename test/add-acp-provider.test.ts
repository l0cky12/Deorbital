import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserMissing, launchChromium } from "./browser.ts";

// Settings > Providers can add an ACP agent three ways: one of the named agents, one from the ACP registry, or a typed command (#422).
// The registry is a stub on a local port and the agent is test/fixtures/fake-acp-agent.mjs, so no real agent or account is involved.

const AGENT = join(import.meta.dirname, "fixtures", "fake-acp-agent.mjs");
const REGISTRY = {
  version: "1.0.0",
  agents: [
    { id: "pinned-coder", name: "Pinned Coder", version: "1.4.0", description: "writes code from a pinned npm package", distribution: { npx: { package: "pinned-coder@1.4.0", args: ["--acp"] } } },
    { id: "archive-only", name: "Archive Only", version: "2.0.0", description: "a binary for another machine", distribution: { binary: { "plan9-mips": { archive: "https://example.com/a.tgz", cmd: "./only" } } } },
  ],
};

test("Add provider takes an ACP agent by name, from the registry or by command, and the agent answers a chat", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-add-acp-"));
  const stub: Server = createServer((_req, res) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(REGISTRY)));
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_ACP_REGISTRY_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, PORT: "0", DEORBITAL_BACKUP_HOURS: "0", FAKE_ACP_LOG: join(tmp, "agent.log") },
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
    const browser = await launchChromium();
    try {
      const page = await (await browser.newContext({ viewport: { width: 1000, height: 900 } })).newPage();
      const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      await page.goto(`${base}/settings#/settings/providers`);
      const [dialog, name, kind, agent, submit] = ["#add-provider", "#provider-name", "#provider-kind", "#provider-agent", "#provider-submit"].map((s) => page.locator(s));
      await page.getByText("No providers yet.").waitFor();
      await page.locator("#provider-add-open").click();

      // The named tools are in the list, with the registry and a typed command after them.
      assert.equal(await agent.isVisible(), false, "the tool list waits for the ACP type");
      await kind.selectOption("acp");
      await page.locator("#provider-agent option").nth(11).waitFor({ state: "attached" });
      assert.deepEqual(await agent.locator("option").allTextContents(), ["OpenCode", "Grok", "Hermes", "Gemini", "Cursor", "Pi", "Muse", "DeepSeek", "Kimi", "GitHub Copilot", "Search the ACP registry…", "Other: type a command"]);
      await agent.selectOption("hermes");
      assert.match(await page.locator("#provider-agent-help").innerText(), /Runs hermes acp on this machine/);
      assert.equal(await name.inputValue(), "Hermes", "the name follows the tool until the person types one");
      assert.equal(await page.locator("#provider-key-field").isVisible(), false);

      // The registry list shows what can run here and disables what cannot.
      await agent.selectOption("__registry");
      await page.locator("#provider-registry-results li").first().waitFor();
      assert.equal(await page.locator("#provider-registry-results li").count(), 2);
      assert.match(await page.locator("#provider-registry-results li").first().innerText(), /Pinned Coder[\s\S]*npx -y pinned-coder@1.4.0 --acp/);
      assert.equal(await page.locator('#provider-registry-results input[value="archive-only"]').isDisabled(), true);
      assert.equal(await name.inputValue(), "", "leaving a named tool takes its name back, so a registry pick can name itself");
      await page.locator('#provider-registry-results input[value="pinned-coder"]').check();
      assert.equal(await name.inputValue(), "Pinned Coder");
      await page.locator("#provider-registry-q").fill("archive");
      await page.locator("#provider-registry-results li").nth(0).waitFor();
      await page.locator("#provider-registry-q").fill("");
      await page.locator('#provider-registry-results input[value="pinned-coder"]').waitFor();
      await page.locator('#provider-registry-results input[value="pinned-coder"]').check();
      await submit.click();
      await page.locator('ul[aria-labelledby="group-On"] .prov-row', { hasText: "Pinned Coder" }).waitFor();
      const registered = (await (await fetch(`${base}/api/providers`)).json()) as { name: string; kind: string; acp: { command: string; args: string[] } }[];
      assert.deepEqual(registered.map((p) => [p.name, p.kind, p.acp.command, p.acp.args]), [["Pinned Coder", "acp", "npx", ["-y", "pinned-coder@1.4.0", "--acp"]]]);

      // What was approved is what the page showed. A different command, a missing one or an entry with no pinned package is refused.
      const stale = await post("/api/providers", { name: "Stale", kind: "acp", registryId: "pinned-coder", expect: "npx -y pinned-coder@9.9.9 --acp" });
      assert.equal(stale.status, 409);
      assert.equal((await post("/api/providers", { name: "Unshown", kind: "acp", registryId: "pinned-coder" })).status, 409);
      assert.equal((await post("/api/providers", { name: "Archive", kind: "acp", registryId: "archive-only", expect: "only" })).status, 400);
      assert.equal((await post("/api/providers", { name: "Two", kind: "acp", preset: "hermes", command: "x" })).status, 400);
      assert.equal((await post("/api/providers", { name: "Env", kind: "acp", command: "x", keyEnv: "PATH" })).status, 400);
      assert.equal(((await (await fetch(`${base}/api/providers`)).json()) as unknown[]).length, 1, "none of those was added");

      // A tool added without a key variable has no key setting on its page.
      const plain = (await (await post("/api/providers", { name: "Plain", kind: "acp", command: `"${process.execPath}" "${AGENT}"` })).json()) as { id: string };
      await page.goto(`${base}/settings#/settings/providers/${plain.id}`);
      await page.reload(); // the provider was added behind the page's back
      await page.locator("#models").getByText("Fast One").waitFor();
      assert.equal(await page.locator("#conn-key-form").isVisible(), false);
      assert.match(await page.locator("#conn-cli-help").innerText(), /Signs in on its own/);
      await page.goto(`${base}/settings#/settings/providers`);
      await page.reload();

      // A typed command, quotes and all, starts the stand-in agent.
      await page.locator("#provider-add-open").click();
      await kind.selectOption("acp");
      await agent.selectOption("__custom");
      await name.fill("Stand-in");
      await page.locator("#provider-command").fill(`"${process.execPath}" "${AGENT}"`);
      await submit.click();
      await page.locator('ul[aria-labelledby="group-On"] .prov-row', { hasText: "Stand-in" }).waitFor();
      await page.reload();
      await page.locator("#provider-add-open").click();
      await kind.selectOption("acp");
      await agent.selectOption("__custom");
      await name.fill("Stand-in keyed");
      await page.locator("#provider-command").fill(`"${process.execPath}" "${AGENT}"`);
      await page.locator("#provider-keyenv").fill("FAKE_AGENT_API_KEY");
      await submit.click();
      await page.locator('ul[aria-labelledby="group-On"] .prov-row', { hasText: "Stand-in keyed" }).waitFor();
      assert.equal(await dialog.evaluate((d: HTMLDialogElement) => d.open), false);

      // Its page lists the models the agent offers and says it signs in on its own.
      const added = ((await (await fetch(`${base}/api/providers`)).json()) as { id: string; name: string }[]).find((p) => p.name === "Stand-in keyed")!;
      await page.locator('ul[aria-labelledby="group-On"] .prov-row', { hasText: "Stand-in keyed" }).click();
      await page.locator("#models").getByText("Fast One").waitFor();
      await page.locator("#models").getByText("Smart Two").waitFor();
      assert.equal(await page.locator("#conn-key-form").isVisible(), true, "a tool with a key variable can store a key");
      assert.match(await page.locator("#conn-key-form-help").innerText(), /handed to the tool as FAKE_AGENT_API_KEY/);
      await page.locator("#conn-key-input").fill("sk-test-key-0123456789");
      await page.locator("#conn-key-save").click();
      await page.locator("#conn-key-badge").getByText("ends in 6789").waitFor();
      assert.ok(!(await page.content()).includes("sk-test-key-0123456789"), "the key is not left on the page");

      // A bot on it answers a chat message, streamed from the agent.
      const bot = (await (await post("/api/bots", { name: "Echo", providerId: added.id, model: "smart-2", tools: [] })).json()) as { id: string };
      const conversation = (await (await post(`/api/bots/${bot.id}/conversations`, {})).json()) as { id: number };
      const sent = await post(`/api/conversations/${conversation.id}/messages`, { content: "hello agent" });
      assert.match(await sent.text(), /\[smart-2\] you said:[\s\S]*hello agent/);
      const keys = readFileSync(join(tmp, "agent.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l).key);
      assert.ok(keys.includes("sk-test-key-0123456789"), "the stored key reached the agent in the variable it was added with");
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
