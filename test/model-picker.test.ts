import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser, Page } from "playwright";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { countText, effortOptions, matchModels, railMarks, railProviders, stepIndex, typedId, type PickerModel } from "../src/web/model-picker.ts";
import { browserMissing, launchChromium } from "./browser.ts";

// The model picker in a chat's header (#333). The rules first, as functions; then the popover in a real Chromium against a
// throwaway app: its provider rail and list by keyboard, search, the states, and picking a model through PATCH. OpenRouter is
// a stub on a local port that answers by API key, so each provider on the rail behaves differently.

const models: PickerModel[] = [
  { id: "google/gemini-hydrogen", name: "Google: Gemini Hydrogen" },
  { id: "stepfun/step-5", name: "StepFun: Step 5" },
  { id: "xiaomi/mimo-v2.6-flash", name: "Xiaomi: MiMo" },
];

test("a search keeps the models whose name or id has it, in their order, and an empty search keeps all", () => {
  assert.deepEqual(matchModels(models, "").map((m) => m.id), models.map((m) => m.id));
  assert.deepEqual(matchModels(models, "  MIMO ").map((m) => m.id), ["xiaomi/mimo-v2.6-flash"]);
  assert.deepEqual(matchModels(models, "google").map((m) => m.id), ["google/gemini-hydrogen"], "by name");
  assert.deepEqual(matchModels(models, "stepfun/").map((m) => m.id), ["stepfun/step-5"], "by id, which the name does not hold");
  assert.deepEqual(matchModels(models, "nothing"), []);
});

test("a typed id that is not in the list can be picked, and a sentence or a listed id cannot", () => {
  assert.equal(typedId(models, "acme/new-model"), "acme/new-model");
  assert.equal(typedId(models, " acme/new-model "), "acme/new-model");
  assert.equal(typedId(models, "stepfun/step-5"), null, "it is in the list");
  assert.equal(typedId(models, "two words"), null);
  assert.equal(typedId(models, "  "), null);
});

test("arrow keys stop at either end and never wrap; Home and End jump", () => {
  assert.equal(stepIndex(3, 0, "ArrowUp"), 0);
  assert.equal(stepIndex(3, 0, "ArrowDown"), 1);
  assert.equal(stepIndex(3, 2, "ArrowDown"), 2);
  assert.equal(stepIndex(3, 1, "Home"), 0);
  assert.equal(stepIndex(3, 1, "End"), 2);
  assert.equal(stepIndex(0, 0, "ArrowDown"), -1);
});

test("the rail marks the bot's own provider with a dot and numbers the second and later one of a kind", () => {
  const list = [
    { id: "a", name: "main", kind: "openrouter" },
    { id: "b", name: "claude", kind: "claude_cli" },
    { id: "c", name: "work", kind: "openrouter" },
    { id: "d", name: "play", kind: "openrouter" },
  ];
  assert.deepEqual(railMarks(list, "c"), [
    { dot: false, number: null },
    { dot: false, number: null },
    { dot: true, number: 2 },
    { dot: false, number: 3 },
  ]);
  assert.deepEqual(railMarks(list, null).map((m) => m.dot), [false, false, false, false]);
});

test("the count line says how many models there are, or how many a search keeps", () => {
  assert.equal(countText(3, 3, false), "3 models");
  assert.equal(countText(1, 1, false), "1 model");
  assert.equal(countText(2, 40, true), "2 of 40 models");
});

test("the rail lists the providers that are on, and the bot's own even when it is off", () => {
  const list = [
    { id: "a", name: "main", kind: "openrouter" },
    { id: "b", name: "old", kind: "openrouter", enabled: false },
    { id: "c", name: "work", kind: "openrouter", enabled: true },
    { id: "d", name: "idle", kind: "codex_cli", enabled: false },
  ];
  assert.deepEqual(railProviders(list, "a").map((p) => p.id), ["a", "c"], "a missing flag counts as on");
  assert.deepEqual(railProviders(list, "b").map((p) => p.id), ["a", "b", "c"], "the bot's own provider stays, off or not");
  assert.deepEqual(railProviders(list, null).map((p) => p.id), ["a", "c"]);
});

test("the effort levels offered are the model's own, plus a saved level the model no longer lists", () => {
  assert.deepEqual(effortOptions(["low", "high"], null), ["low", "high"]);
  assert.deepEqual(effortOptions(["low", "high"], "high"), ["low", "high"]);
  assert.deepEqual(effortOptions(["low", "high"], "ultra"), ["low", "high", "ultra"]);
});

const FIXTURE = readFileSync(join(import.meta.dirname, "fixtures", "openrouter-models.json"), "utf8");
const BIG = 600;
const LONG_NAME = "Vendor: A model whose name runs on and on and on and on and on and on and on and on and on until it needs more than two lines";
const CODEX_MODELS = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "codex-models.json"), "utf8")) as { models: object[] };
const codexList = JSON.stringify({
  models: [
    ...CODEX_MODELS.models,
    ...Array.from({ length: BIG - 1 }, (_, i) => ({ slug: `vendor-model-${i}`, display_name: `Vendor Model ${i}`, visibility: "list", context_window: 8000, default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] })),
  ],
});
const bigList = JSON.stringify({
  data: [
    { id: "vendor/long-one", name: LONG_NAME, context_length: 8000 },
    ...Array.from({ length: BIG - 1 }, (_, i) => ({ id: `vendor/model-${i}`, name: `Vendor: Model ${i}`, context_length: 8000 })),
  ],
});

describe("the model picker in a browser", { skip: browserMissing(), timeout: 240_000 }, () => {
  let tmp = "";
  let stub: Server;
  let app: ChildProcess;
  let browser: Browser;
  let base = "";
  let botId = "";
  const providerIds: Record<string, string> = {};
  const asked: { key: string; model: string }[] = [];
  let codexLog = "";
  let coderId = "";
  let idleId = "";

  const json = async (path: string, init?: RequestInit) => {
    const res = await fetch(base + path, { ...init, headers: { "Content-Type": "application/json" } });
    return { status: res.status, body: (await res.json()) as any };
  };
  const bot = async () => (await json(`/api/bots/${botId}`)).body as { providerId: string; model: string };
  const reset = () => json(`/api/bots/${botId}`, { method: "PATCH", body: JSON.stringify({ providerId: providerIds.alpha, model: "stepfun/step-5" }) });

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-model-picker-"));
    codexLog = join(tmp, "codex.log");
    stub = createServer((req, res) => {
      const key = String(req.headers.authorization ?? "").replace("Bearer ", "");
      const reply = (status: number, body: string, after = 0) => setTimeout(() => res.writeHead(status, { "Content-Type": "application/json" }).end(body), after);
      if (req.method === "POST") {
        let raw = "";
        req.on("data", (d) => (raw += d));
        req.on("end", () => {
          asked.push({ key, model: JSON.parse(raw).model });
          reply(200, JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
        });
      } else if (key === "big") reply(200, bigList);
      else if (key === "bad") reply(200, JSON.stringify({ nope: true }));
      else if (key === "empty") reply(200, JSON.stringify({ data: [] }));
      else if (key === "slow") reply(200, FIXTURE, 1500);
      else reply(200, FIXTURE);
    });
    await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
    const db = openDb(join(tmp, "app.db"));
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    for (const [name, key] of [["alpha", "alpha"], ["beta", "big"], ["delta", "bad"], ["eps", "empty"], ["slow", "slow"]] as const) {
      providerIds[name] = vault.add(LOCAL_OWNER, { name, kind: "openrouter", apiKey: key }).id;
    }
    providerIds.gamma = vault.add(LOCAL_OWNER, { name: "gamma", kind: "claude_cli" }).id;
    for (const name of ["hid", "allhid", "offp"]) providerIds[name] = vault.add(LOCAL_OWNER, { name, kind: "openrouter", apiKey: name }).id;
    providerIds.codex = vault.add(LOCAL_OWNER, { name: "codex", kind: "codex_cli" }).id;
    providerIds.codexoff = vault.add(LOCAL_OWNER, { name: "codexoff", kind: "codex_cli" }).id;
    db.close();
    const codexPath = join(tmp, "codex");
    writeFileSync(codexPath, `#!/usr/bin/env node\nconst fs = require("node:fs");\nconst argv = process.argv.slice(2);\nif (argv[0] === "--version") { console.log("codex-cli 0.173.0"); process.exit(0); }\nif (argv[0] === "debug") { process.stdout.write(${JSON.stringify(codexList)}); process.exit(0); }\nfs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify(argv) + "\\n");\nfs.writeFileSync(argv[argv.indexOf("-o") + 1], "codex answered");\n`);
    chmodSync(codexPath, 0o755);
    app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
      env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_OPENROUTER_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, DEORBITAL_CLAUDE_COMMAND: join(tmp, "no-such-claude"), DEORBITAL_CODEX_COMMAND: codexPath, PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    base = await new Promise<string>((resolve, reject) => {
      let out = "";
      app.stdout!.on("data", (d) => {
        out += d;
        const m = /running at (http:\/\/[^\s]+)/.exec(out);
        if (m) resolve(m[1]!);
      });
      app.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
    });
    const made = await json("/api/bots", { method: "POST", body: JSON.stringify({ name: "Helper", instructions: "Help.", providerId: providerIds.alpha, model: "stepfun/step-5", tools: [], skills: [] }) });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    botId = made.body.id;
    const makeBot = async (name: string, provider: string) => {
      const res = await json("/api/bots", { method: "POST", body: JSON.stringify({ name, instructions: "Help.", providerId: providerIds[provider], model: "gpt-6.2-sol", tools: [], skills: [] }) });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body.id as string;
    };
    coderId = await makeBot("Coder", "codex");
    idleId = await makeBot("Idle", "codexoff");
    await json(`/api/providers/${providerIds.codexoff}`, { method: "PUT", body: JSON.stringify({ enabled: false }) });
    const hide = (provider: string, body: object) => json(`/api/providers/${providerIds[provider]}/visibility`, { method: "PUT", body: JSON.stringify(body) });
    await hide("hid", { model: "~google/gemini-hydrogen-latest", shown: false });
    await hide("hid", { model: "xiaomi/mimo-v2.6-flash-mopd", shown: false });
    await hide("allhid", { base: "none" });
    await json(`/api/providers/${providerIds.offp}`, { method: "PUT", body: JSON.stringify({ enabled: false }) });
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    await new Promise<void>((r) => (stub ? stub.close(() => r()) : r()));
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  const phone = { viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true };
  async function visit(context: object = { viewport: { width: 1280, height: 800 } }): Promise<Page> {
    await reset();
    const page = await (await browser.newContext(context)).newPage();
    await page.goto(`${base}/?bot=${botId}`);
    return page;
  }
  async function openPicker(page: Page): Promise<void> {
    await page.locator("#model-trigger").click();
    await page.locator(".mp-row").first().waitFor();
  }
  const tab = (page: Page, name: string) => page.locator(`.mp-tab[title^="${name} ("]`);
  const tabNames = (page: Page) => page.locator(".mp-tab").evaluateAll((tabs) => tabs.map((t) => (t as HTMLElement).title.split(" (")[0]!));
  const selectedTab = (page: Page) => page.locator('.mp-tab[aria-selected="true"]').evaluate((t) => (t as HTMLElement).title.split(" (")[0]!);
  const focused = (page: Page) => page.evaluate(() => document.activeElement?.className + "|" + ((document.activeElement as HTMLElement | null)?.title ?? ""));

  test("the header's model is a button that opens a 360px popover: a rail with one icon per provider, then the provider's name, search, count and rows", async () => {
    const page = await visit();
    assert.equal(await page.locator("#model-trigger").getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator("#model-trigger code").textContent(), "stepfun/step-5", "the trigger shows the bot's model, where #chat-meta showed it before");
    await openPicker(page);
    assert.equal(await page.locator("#model-trigger").getAttribute("aria-expanded"), "true");
    const box = (await page.locator("#model-picker").boundingBox())!;
    assert.equal(Math.round(box.width), 360);
    assert.equal(Math.round((await page.locator(".mp-rail").boundingBox())!.width), 52);
    assert.equal(await page.locator(".mp-rail").getAttribute("role"), "tablist");
    assert.equal(await page.locator(".mp-rail").getAttribute("aria-orientation"), "vertical");
    assert.equal(await page.locator("select").evaluateAll((s) => s.filter((e) => e.closest("#model-picker")).length), 0, "the rail is never a select");
    assert.equal(await page.locator(".mp-tab").count(), 9, "one icon per provider that is on");
    assert.equal(await tab(page, "offp").count(), 0, "a provider that is off is not on the rail while the bot is elsewhere");
    assert.equal(await page.locator(".mp-dot").count(), 1, "a dot on the bot's own provider only");
    assert.equal(await tab(page, "alpha").locator(".mp-dot").count(), 1);
    assert.equal(await page.locator(".mp-name-head").textContent(), "alpha");
    assert.equal(await page.locator(".mp-runtime").textContent(), "OpenRouter");
    assert.equal(await page.locator(".mp-count").textContent(), "3 models");
    assert.equal(await page.locator(".mp-row").count(), 3);
    assert.equal(await page.locator(".mp-tag").count(), 0, "no default tag where no provider reports a default");
    assert.deepEqual(await page.locator(".mp-row").evaluateAll((rows) => rows.map((r) => [r.getAttribute("aria-checked"), (r as HTMLElement).title])), [
      ["false", "~google/gemini-hydrogen-latest"],
      ["true", "stepfun/step-5"],
      ["false", "xiaomi/mimo-v2.6-flash-mopd"],
    ]);
    assert.equal(Math.round((await page.locator(".mp-row").first().boundingBox())!.height), 40);
    assert.equal(await page.locator(".mp-row .mp-label").first().textContent(), "Google: Gemini Hydrogen Latest", "a row shows the name only");
  });

  test("the rail is one tab stop: Arrow Up and Down move and select, Home and End jump, and neither wraps", async () => {
    const page = await visit();
    await openPicker(page);
    const names = await tabNames(page);
    assert.equal(await page.locator('.mp-tab[tabindex="0"]').count(), 1, "one tab stop");
    await tab(page, "alpha").focus();
    await tab(page, "alpha").press("Home");
    assert.equal(await selectedTab(page), names[0]);
    await page.keyboard.press("ArrowUp");
    assert.equal(await selectedTab(page), names[0], "Arrow Up at the top stays");
    await page.keyboard.press("ArrowDown");
    assert.equal(await selectedTab(page), names[1], "Arrow Down moves and selects");
    assert.equal(await page.locator(".mp-name-head").textContent(), names[1], "the pane follows");
    assert.equal(await page.locator('.mp-tab[tabindex="0"]').count(), 1);
    assert.equal(await page.locator(".mp-tab:focus").getAttribute("aria-selected"), "true", "focus is on the selected tab");
    await page.keyboard.press("ArrowUp");
    assert.equal(await selectedTab(page), names[0]);
    await page.keyboard.press("End");
    assert.equal(await selectedTab(page), names.at(-1));
    await page.keyboard.press("ArrowDown");
    assert.equal(await selectedTab(page), names.at(-1), "Arrow Down at the bottom stays: no wrap");
    await page.keyboard.press("Home");
    assert.equal(await selectedTab(page), names[0]);
  });

  test("Tab goes from the rail to the search field to the buttons of a state, and the arrows move through the list", async () => {
    const page = await visit();
    await openPicker(page);
    await tab(page, "gamma").click();
    await page.getByText("gamma is not installed on this machine.").waitFor();
    await tab(page, "gamma").focus();
    await page.keyboard.press("Tab");
    assert.match(await focused(page), /^mp-search/, "after the rail comes the search field");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Check again", "then the state's button");

    await tab(page, "alpha").click();
    await page.locator(".mp-row").first().waitFor();
    await page.locator(".mp-search").focus();
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).title), "stepfun/step-5", "from the search, Arrow Down lands on the checked row");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).title), "xiaomi/mimo-v2.6-flash-mopd");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).title), "xiaomi/mimo-v2.6-flash-mopd", "the list does not wrap");
    await page.keyboard.press("Home");
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).title), "~google/gemini-hydrogen-latest");
    await page.keyboard.press("End");
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).title), "xiaomi/mimo-v2.6-flash-mopd");
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowUp");
    assert.match(await focused(page), /^mp-search/, "Arrow Up from the first row returns to the search field");
    assert.equal(await page.locator('.mp-row[tabindex="0"]').count(), 0, "rows are not tab stops");
  });

  test("Escape closes the popover and puts focus back on the model", async () => {
    const page = await visit();
    await openPicker(page);
    await page.locator(".mp-search").focus();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#model-picker").isHidden(), true);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "model-trigger");
    assert.equal(await page.locator("#model-trigger").getAttribute("aria-expanded"), "false");
    await page.locator("#model-trigger").click();
    await page.locator(".mp-row").first().waitFor();
    await tab(page, "beta").focus();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#model-picker").isHidden(), true, "from the rail too");
  });

  test("search matches a model's name and its id, shows how many are kept, and offers an id that is not in the list", async () => {
    const page = await visit();
    await openPicker(page);
    const search = page.locator(".mp-search");
    const ids = () => page.locator(".mp-row").evaluateAll((rows) => rows.map((r) => (r as HTMLElement).title));
    await search.fill("google");
    assert.deepEqual(await ids(), ["~google/gemini-hydrogen-latest"], "by name, and a search that matches is not offered as an id");
    assert.equal(await page.locator(".mp-count").textContent(), "1 of 3 models");
    await search.fill("xiaomi/mimo");
    assert.deepEqual(await ids(), ["xiaomi/mimo-v2.6-flash-mopd"], "by id");
    await search.fill("step-5");
    assert.deepEqual(await ids(), ["stepfun/step-5"], "a listed id is not offered twice");
    await search.fill("acme/new-model");
    assert.deepEqual(await ids(), ["acme/new-model"], "an id nobody listed can still be picked");
    assert.equal(await page.locator(".mp-row").textContent(), "Use acme/new-model");
    await search.fill("no such thing");
    assert.equal(await page.locator(".mp-row").count(), 0);
    await page.getByText("No model matches “no such thing”.").waitFor();
    await search.fill("acme/new-model");
    await search.press("Enter");
    await page.waitForFunction(() => document.querySelector("#model-trigger code")?.textContent === "acme/new-model");
    assert.equal((await bot()).model, "acme/new-model", "Enter picks the first row and saves it through the bot update");
    assert.equal(await page.locator("#model-picker").isHidden(), true);
  });

  test("the states: loading, failed, not installed and no models, each with its way forward", async () => {
    const page = await visit();
    await openPicker(page);
    await tab(page, "slow").click();
    await page.getByText("Loading models…").waitFor();
    await page.locator(".mp-row").first().waitFor();
    await tab(page, "delta").click();
    await page.getByText("Could not load the models: OpenRouter models response has no data list").waitFor();
    assert.equal(await page.getByRole("button", { name: "Try again" }).count(), 1);
    await tab(page, "gamma").click();
    await page.getByText("gamma is not installed on this machine.").waitFor();
    assert.equal(await page.locator(".mp-runtime").textContent(), "Claude CLI · not installed");
    assert.equal(await page.getByRole("button", { name: "Check again" }).count(), 1);
    await tab(page, "eps").click();
    await page.getByText("This provider shows no models.").waitFor();
    assert.equal(await page.getByRole("link", { name: "Open Providers" }).getAttribute("href"), "/settings#/settings/providers");
    assert.equal(await page.locator(".mp-count").textContent(), "0 models");
    await page.locator(".mp-search").fill("acme/typed");
    assert.equal(await page.locator(".mp-row").textContent(), "Use acme/typed", "a typed id can be picked when the list is empty");
  });

  test("a pick from another provider on the rail saves through PATCH, shows in the header, and the next reply uses it", async () => {
    const page = await visit();
    await openPicker(page);
    await tab(page, "beta").click();
    await page.locator(".mp-row").nth(5).waitFor();
    assert.equal(await tab(page, "beta").locator(".mp-num").count(), 1, "a second OpenRouter provider carries a number");
    const titles = await tabNames(page);
    assert.equal(await tab(page, "beta").locator(".mp-num").textContent(), String(titles.slice(0, titles.indexOf("beta") + 1).filter((t) => ["alpha", "allhid", "beta", "delta", "eps", "hid", "slow"].includes(t)).length), "numbered by its place among the OpenRouter providers on the rail");
    const saves: object[] = [];
    page.on("request", (r) => r.method() === "PATCH" && saves.push(JSON.parse(r.postData() ?? "{}")));
    await page.locator('.mp-row[title="vendor/model-7"]').click();
    await page.waitForFunction(() => document.querySelector("#model-trigger code")?.textContent === "vendor/model-7");
    assert.deepEqual(saves, [{ providerId: providerIds.beta, model: "vendor/model-7" }]);
    assert.deepEqual(await bot(), { ...(await bot()), providerId: providerIds.beta, model: "vendor/model-7" });
    assert.equal(await page.locator("#model-picker").isHidden(), true);

    await page.locator("#model-trigger").click();
    await page.locator(".mp-row").first().waitFor();
    assert.equal(await page.locator(".mp-name-head").textContent(), "beta", "it opens on the bot's provider now");
    assert.equal(await page.locator('.mp-row[title="vendor/model-7"]').getAttribute("aria-checked"), "true");

    const conversation = (await json(`/api/bots/${botId}/conversations`, { method: "POST", body: "{}" })).body.id as string;
    asked.length = 0;
    await (await fetch(`${base}/api/conversations/${conversation}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "hi" }) })).text();
    assert.deepEqual(asked.at(-1), { key: "big", model: "vendor/model-7" }, "the reply went to the new provider and model");
  });

  const radios = (page: Page) => page.locator('.mp-row[role="radio"]').evaluateAll((rows) => rows.map((r) => (r as HTMLElement).title));
  const activeTitle = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement).title || document.activeElement?.textContent);
  const more = (page: Page) => page.locator(".mp-more");
  const MIMO = "xiaomi/mimo-v2.6-flash-mopd";
  const GEMINI = "~google/gemini-hydrogen-latest";

  test("Hidden models is the last row with a count and a chevron, and Enter, Space or a click opens it into pickable rows", async () => {
    const page = await visit();
    await openPicker(page);
    await tab(page, "hid").click();
    await page.locator(".mp-more").waitFor();
    assert.deepEqual(await radios(page), ["stepfun/step-5"], "hidden models are not rows until the row is opened");
    assert.equal(await page.locator(".mp-count").textContent(), "1 model", "the count line counts the rows shown");
    assert.equal(await more(page).textContent(), "Hidden models2");
    assert.equal(await more(page).locator(".mp-chip").textContent(), "2");
    assert.equal(await more(page).locator(".mp-chev").count(), 1);
    assert.equal(await more(page).getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator(".mp-row").last().getAttribute("class"), "mp-row mp-more", "it is the last row");
    assert.equal(Math.round((await more(page).boundingBox())!.height), 40);

    await page.locator(".mp-search").focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    assert.equal(await activeTitle(page), "Hidden models2", "the arrow keys reach it");
    await page.keyboard.press("Enter");
    assert.equal(await more(page).getAttribute("aria-expanded"), "true");
    assert.deepEqual(await radios(page), ["stepfun/step-5", GEMINI, MIMO], "the hidden models are normal rows, after the shown ones");
    assert.equal(await activeTitle(page), "Hidden models2", "focus stays on the row");
    assert.equal(await page.locator(".mp-row").last().getAttribute("title"), MIMO, "the hidden rows follow the row");
    await page.keyboard.press("Space");
    assert.deepEqual(await radios(page), ["stepfun/step-5"], "Space closes it again");
    await more(page).click();
    assert.deepEqual(await radios(page), ["stepfun/step-5", GEMINI, MIMO], "a click opens it");
    assert.equal(await page.locator(".mp-count").textContent(), "1 model");
    await tab(page, "alpha").click();
    await tab(page, "hid").click();
    await page.locator(".mp-more").waitFor();
    assert.equal(await more(page).getAttribute("aria-expanded"), "false", "a provider opens with it closed");
  });

  test("picking a hidden model saves through the bot update like any other row", async () => {
    const page = await visit();
    await openPicker(page);
    await tab(page, "hid").click();
    await more(page).waitFor();
    await more(page).click();
    const saves: object[] = [];
    page.on("request", (r) => r.method() === "PATCH" && saves.push(JSON.parse(r.postData() ?? "{}")));
    await page.locator(".mp-row").last().focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction((m) => document.querySelector("#model-trigger code")?.textContent === m, MIMO);
    assert.deepEqual(saves, [{ providerId: providerIds.hid, model: MIMO }]);
    assert.deepEqual(await bot(), { ...(await bot()), providerId: providerIds.hid, model: MIMO });

    await page.locator("#model-trigger").click();
    await more(page).waitFor();
    assert.equal(await more(page).getAttribute("aria-expanded"), "true", "a bot on a hidden model sees it checked: the row opens by itself");
    assert.equal(await page.locator(`.mp-row[title="${MIMO}"]`).getAttribute("aria-checked"), "true");
    assert.equal(await page.locator(`.mp-row[title="${GEMINI}"]`).getAttribute("aria-checked"), "false");
  });

  test("a search keeps Hidden models open with only the hidden models that match, and closing it waits for the search to clear", async () => {
    const page = await visit();
    await openPicker(page);
    await tab(page, "hid").click();
    await more(page).waitFor();
    const search = page.locator(".mp-search");
    await search.fill("mimo");
    assert.deepEqual(await radios(page), [MIMO], "no shown model matches, and the matching hidden one is a row");
    assert.equal(await more(page).getAttribute("aria-expanded"), "true");
    assert.equal(await more(page).locator(".mp-chip").textContent(), "1", "the number is how many the search keeps");
    assert.equal(await page.locator(".mp-count").textContent(), "1 of 3 models", "a search counts the hidden models it keeps too");
    assert.equal(await page.getByText("No model matches").count(), 0);
    assert.equal(await page.locator(".mp-row").filter({ hasText: "Use " }).count(), 0, "a hidden model is not offered as a typed id");
    await more(page).click();
    assert.equal(await more(page).getAttribute("aria-expanded"), "true", "a click does not close it while there is search text");
    await search.fill("step");
    assert.deepEqual(await radios(page), ["stepfun/step-5"], "shown matches stay rows");
    assert.equal(await more(page).locator(".mp-chip").textContent(), "0");
    await search.fill("");
    assert.equal(await more(page).getAttribute("aria-expanded"), "false", "it goes back to how it was");
    await search.fill("mimo");
    await search.press("Enter");
    await page.waitForFunction((m) => document.querySelector("#model-trigger code")?.textContent === m, MIMO);
    assert.equal((await bot()).model, MIMO, "Enter in the search picks the first model, never the Hidden models row");
  });

  test("Hidden models is not drawn when nothing is hidden, and the keys stop at the ends with it and without it", async () => {
    const page = await visit();
    await openPicker(page);
    assert.equal(await more(page).count(), 0, "alpha has no hidden models");
    await page.locator(".mp-search").focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    assert.equal(await activeTitle(page), MIMO);
    await page.keyboard.press("ArrowDown");
    assert.equal(await activeTitle(page), MIMO, "no wrap without the row");

    await tab(page, "hid").click();
    await more(page).waitFor();
    await page.locator(".mp-search").focus();
    await page.keyboard.press("ArrowDown");
    assert.equal(await activeTitle(page), "stepfun/step-5");
    await page.keyboard.press("End");
    assert.equal(await activeTitle(page), "Hidden models2", "End goes to the row when it is closed");
    await page.keyboard.press("ArrowDown");
    assert.equal(await activeTitle(page), "Hidden models2", "no wrap past it");
    await page.keyboard.press("Home");
    assert.equal(await activeTitle(page), "stepfun/step-5");
    await page.keyboard.press("ArrowUp");
    assert.match(await focused(page), /^mp-search/);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.press("End");
    assert.equal(await activeTitle(page), MIMO, "End goes to the last hidden model when it is open");
    await page.keyboard.press("ArrowDown");
    assert.equal(await activeTitle(page), MIMO);
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    assert.equal(await activeTitle(page), "Hidden models2", "going up passes through the row");
  });

  test("a provider that is off and has the bot on it is dimmed and its runtime line says Off, and another provider has no Effort row", async () => {
    const page = await visit();
    await json(`/api/bots/${botId}`, { method: "PATCH", body: JSON.stringify({ providerId: providerIds.offp, model: "stepfun/step-5" }) });
    await json(`/api/providers/${providerIds.offp}`, { method: "PUT", body: JSON.stringify({ enabled: false }) });
    await openPicker(page);
    assert.equal(await page.locator(".mp-name-head").textContent(), "offp", "it opens on the bot's provider although it is off");
    assert.equal(await page.locator(".mp-runtime").textContent(), "OpenRouter · Off");
    assert.equal(await page.locator(".mp-pane").getAttribute("class"), "mp-pane mp-off");
    assert.equal(await tab(page, "offp").getAttribute("class"), "mp-tab mp-off");
    assert.equal(await tab(page, "offp").getAttribute("aria-label"), "offp, this bot's provider, off");
    assert.equal(await tab(page, "offp").locator(".mp-mark").evaluate((e) => getComputedStyle(e).opacity), "0.5", "the icon is dimmed");
    assert.equal(await page.locator(".mp-name-head").evaluate((e) => getComputedStyle(e).color), await page.locator(".mp-runtime").evaluate((e) => getComputedStyle(e).color), "the name takes the muted colour");
    assert.equal(await page.locator('.mp-row[title="stepfun/step-5"]').getAttribute("aria-checked"), "true", "its models are still rows");
    assert.equal(await tab(page, "alpha").getAttribute("class"), "mp-tab", "the others are not dimmed");

    await tab(page, "alpha").click();
    await page.locator(".mp-row").first().waitFor();
    assert.equal(await page.locator(".mp-pane").getAttribute("class"), "mp-pane");
    assert.equal(await page.locator(".mp-runtime").textContent(), "OpenRouter");
    assert.equal(await page.locator("#model-picker").getByText("Effort").count(), 0, "no Effort row on another provider");
    await tab(page, "hid").click();
  });

  test("when every model of a provider is hidden it says so, offers Settings, and the Hidden models row still opens", async () => {
    const page = await visit();
    await openPicker(page);
    await tab(page, "allhid").click();
    await more(page).waitFor();
    await page.getByText("Every model of this provider is hidden.").waitFor();
    assert.equal(await page.getByRole("link", { name: "Open Providers" }).getAttribute("href"), "/settings#/settings/providers");
    assert.equal(await page.locator(".mp-count").textContent(), "0 models");
    assert.deepEqual(await radios(page), []);
    assert.equal(await more(page).locator(".mp-chip").textContent(), "3");
    assert.equal(await page.getByText("This provider shows no models.").count(), 0, "it is not the empty state");
    await page.locator(".mp-search").focus();
    await page.keyboard.press("ArrowDown");
    assert.equal(await activeTitle(page), "Hidden models3", "the row is the only one, and the arrows reach it");
    await page.keyboard.press("Enter");
    assert.deepEqual(await radios(page), [GEMINI, "stepfun/step-5", MIMO]);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("#model-trigger code")?.textContent === "~google/gemini-hydrogen-latest");
    assert.equal((await bot()).providerId, providerIds.allhid);
  });

  test("on a phone Hidden models is 44px and opens by touch", async () => {
    const page = await visit(phone);
    await page.locator("#model-trigger").tap();
    await page.locator(".mp-row").first().waitFor();
    await tab(page, "hid").tap();
    await more(page).waitFor();
    assert.equal(Math.round((await more(page).boundingBox())!.height), 44);
    await more(page).tap();
    assert.deepEqual(await radios(page), ["stepfun/step-5", GEMINI, MIMO]);
  });

  test("a long name wraps to two lines and is cut, and the list shows eight whole rows at rest", async () => {
    const page = await visit();
    await openPicker(page);
    await tab(page, "beta").click();
    await page.locator(".mp-row").nth(10).waitFor();
    const long = page.locator('.mp-row[title="vendor/long-one"]');
    assert.equal(Math.round((await long.boundingBox())!.height), 40);
    assert.equal(await long.locator(".mp-label").evaluate((e) => e.scrollHeight > e.clientHeight), true, "the third line is cut");
    assert.equal(await page.locator(".mp-list").evaluate((e) => Math.round(e.getBoundingClientRect().height)), 320, "eight rows of 40px");
    assert.equal(await page.locator(".mp-list").evaluate((e) => e.scrollHeight > e.clientHeight), true, "the rest scrolls");
  });

  test("opening on a long list and typing in the search stay fast", async () => {
    const page = await visit();
    await openPicker(page);
    const began = Date.now();
    await tab(page, "beta").click();
    await page.waitForFunction((n) => document.querySelectorAll(".mp-row").length === n, BIG);
    const opened = Date.now() - began;
    const typed = await page.evaluate(async () => {
      const input = document.querySelector<HTMLInputElement>(".mp-search")!;
      const started = performance.now();
      for (const q of ["m", "mo", "mod", "mode", "model", "model-", "model-4", "model-42"]) {
        input.value = q;
        input.dispatchEvent(new Event("input"));
      }
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      return { ms: performance.now() - started, rows: document.querySelectorAll(".mp-row").length };
    });
    assert.ok(opened < 2000, `opening on ${BIG} models took ${opened}ms`);
    assert.ok(typed.ms < 500, `typing in the search over ${BIG} models took ${Math.round(typed.ms)}ms`);
    console.log(`model picker, ${BIG} models: provider tab to ${BIG} rows ${opened}ms; 8 keystrokes of search ${Math.round(typed.ms)}ms`);
    assert.equal(typed.rows, 11, "model-42 and model-420 to model-429");
  });

  type Stored = { providerId: string; model: string; effort: string | null; effortSeq: number };
  const coder = async () => (await json(`/api/bots/${coderId}`)).body as Stored;
  async function visitBot(id: string, context: object = { viewport: { width: 1280, height: 800 } }): Promise<Page> {
    const page = await (await browser.newContext(context)).newPage();
    await page.goto(`${base}/?bot=${id}`);
    await page.locator("#model-trigger").waitFor();
    return page;
  }
  async function visitCoder(context?: object): Promise<Page> {
    await json(`/api/bots/${coderId}`, { method: "PATCH", body: JSON.stringify({ providerId: providerIds.codex, model: "gpt-6.2-sol" }) });
    await json(`/api/bots/${coderId}/effort`, { method: "PUT", body: JSON.stringify({ effort: null, seq: (await coder()).effortSeq }) });
    return visitBot(coderId, context);
  }
  const effortSelect = (page: Page) => page.getByLabel("Effort");
  const footShown = (page: Page) => page.locator(".mp-foot").isVisible();
  const effortSaved = (page: Page) => page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith(`/api/bots/${coderId}/effort`));
  const putBodies = (page: Page) => {
    const bodies: object[] = [];
    page.on("request", (r) => r.method() === "PUT" && r.url().endsWith("/effort") && bodies.push(JSON.parse(r.postData() ?? "{}")));
    return bodies;
  };
  const optionValues = (page: Page) => effortSelect(page).locator("option").evaluateAll((o) => o.map((e) => (e as HTMLOptionElement).value));

  test("the Effort select sits at the foot of the pane on the bot's own provider, with the model's levels and a default choice", async () => {
    const page = await visitCoder();
    await openPicker(page);
    await effortSelect(page).waitFor();
    assert.equal(await page.locator(".mp-pane").getAttribute("data-own"), "true");
    assert.equal(await effortSelect(page).evaluate((e) => e.tagName), "SELECT");
    assert.equal(await page.locator(".mp-effort-label").textContent(), "Effort");
    assert.deepEqual(await optionValues(page), ["", "low", "medium", "high", "xhigh", "max", "ultra"]);
    assert.equal(await effortSelect(page).locator("option").first().textContent(), "Model default (low)");
    assert.equal(await effortSelect(page).inputValue(), "", "no saved effort selects the default choice");
    const list = (await page.locator(".mp-list").boundingBox())!;
    const foot = (await page.locator(".mp-foot").boundingBox())!;
    assert.ok(foot.y >= list.y + list.height, "the control is below the list");

    await tab(page, "alpha").click();
    await page.locator(".mp-row").first().waitFor();
    assert.equal(await footShown(page), false, "another provider has no Effort control");
    assert.equal(await page.locator(".mp-pane").getAttribute("data-own"), "false");
    await tab(page, "codex").click();
    await effortSelect(page).waitFor();
    assert.equal(await page.locator(".mp-pane").getAttribute("data-own"), "true");
  });

  test("a model with no levels has no Effort control, and the control stays when the bot's provider is off", async () => {
    const helper = await visit();
    await openPicker(helper);
    assert.equal(await footShown(helper), false, "OpenRouter lists no efforts");
    assert.equal(await helper.locator(".mp-pane").getAttribute("data-own"), "true");

    const idle = await visitBot(idleId);
    await openPicker(idle);
    assert.equal(await idle.locator(".mp-tab.mp-off").count(), 1, "the bot's own provider is on the rail, dimmed");
    await effortSelect(idle).waitFor();
    assert.equal(await footShown(idle), true, "the bot still runs there, so it can still set its effort");
    assert.equal(await idle.locator(".mp-pane").getAttribute("data-own"), "true");
  });

  test("Tab goes from the rail to the search field to Effort, and Escape still closes", async () => {
    const page = await visitCoder();
    await openPicker(page);
    await effortSelect(page).waitFor();
    await tab(page, "codex").focus();
    await page.keyboard.press("Tab");
    assert.match(await focused(page), /^mp-search/);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "mp-effort", "the list rows are not tab stops, so Effort is next");
    await page.keyboard.press("Shift+Tab");
    assert.match(await focused(page), /^mp-search/);
    await page.locator(".mp-search").press("ArrowDown");
    await page.keyboard.press("End");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Hidden models3", "the arrow keys still end on the Hidden models row");
    await effortSelect(page).focus();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#model-picker").isHidden(), true);
  });

  test("a change saves through PUT with the seq last read, shows on the next open, and Model default saves null", async () => {
    const page = await visitCoder();
    const bodies = putBodies(page);
    const before = await coder();
    await openPicker(page);
    await effortSelect(page).waitFor();
    const first = effortSaved(page);
    await effortSelect(page).selectOption("high");
    assert.equal((await first).status(), 200);
    assert.deepEqual(bodies, [{ effort: "high", seq: before.effortSeq }]);
    assert.deepEqual(await coder(), { ...before, effort: "high", effortSeq: before.effortSeq + 1 });
    assert.equal(await effortSelect(page).inputValue(), "high");
    assert.equal(await page.locator("#model-picker").isVisible(), true, "saving an effort does not close the picker");

    const second = effortSaved(page);
    await effortSelect(page).selectOption("");
    await second;
    assert.deepEqual(bodies.at(-1), { effort: null, seq: before.effortSeq + 1 }, "the seq came back from the last save");
    assert.equal((await coder()).effort, null);

    await effortSelect(page).selectOption("max");
    await page.waitForFunction(() => !(document.querySelector("#mp-effort") as HTMLSelectElement).disabled);
    await page.keyboard.press("Escape");
    await page.locator("#model-trigger").click();
    await effortSelect(page).waitFor();
    assert.equal(await effortSelect(page).inputValue(), "max", "it opens on the saved level");
  });

  test("a stale seq gets a 409: the control shows the stored level and the next change uses the new seq", async () => {
    const page = await visitCoder();
    const bodies = putBodies(page);
    await openPicker(page);
    await effortSelect(page).waitFor();
    const read = await coder();
    assert.equal((await json(`/api/bots/${coderId}/effort`, { method: "PUT", body: JSON.stringify({ effort: "low", seq: read.effortSeq }) })).status, 200, "another tab saves first");

    const stale = effortSaved(page);
    await effortSelect(page).selectOption("max");
    const res = await stale;
    assert.equal(res.status(), 409);
    assert.deepEqual(await res.json(), { error: "this bot's effort changed since the page loaded it", expect: read.effortSeq + 1 });
    await page.waitForFunction(() => (document.querySelector("#mp-effort") as HTMLSelectElement).value === "low");
    assert.match((await page.locator(".mp-error").textContent()) ?? "", /changed somewhere else/);
    assert.equal((await coder()).effort, "low", "the stale value was not retried");
    assert.equal(bodies.length, 1);

    const again = effortSaved(page);
    await effortSelect(page).selectOption("max");
    assert.equal((await again).status(), 200);
    assert.deepEqual(bodies.at(-1), { effort: "max", seq: read.effortSeq + 1 });
    assert.equal((await coder()).effort, "max");
  });

  test("picking a model clears the saved effort and the footer follows the new model: its own levels, or no control", async () => {
    const page = await visitCoder();
    await openPicker(page);
    await effortSelect(page).selectOption("ultra");
    await page.waitForFunction(() => (document.querySelector("#mp-effort") as HTMLSelectElement).value === "ultra" && !(document.querySelector("#mp-effort") as HTMLSelectElement).disabled);
    const saved = await coder();
    await page.locator('.mp-row[title="gpt-5.5"]').click();
    await page.waitForFunction(() => document.querySelector("#model-trigger code")?.textContent === "gpt-5.5");
    assert.deepEqual(await coder(), { ...saved, model: "gpt-5.5", effort: null, effortSeq: saved.effortSeq + 1 });

    await page.locator("#model-trigger").click();
    await effortSelect(page).waitFor();
    assert.deepEqual(await optionValues(page), ["", "low", "medium", "high", "xhigh"], "the new model's levels, with no ultra");
    assert.equal(await effortSelect(page).locator("option").first().textContent(), "Model default (medium)");
    assert.equal(await effortSelect(page).inputValue(), "");

    await page.locator(".mp-search").fill("acme/new-model");
    await page.locator(".mp-search").press("Enter");
    await page.waitForFunction(() => document.querySelector("#model-trigger code")?.textContent === "acme/new-model");
    await page.locator("#model-trigger").click();
    await page.locator(".mp-row").first().waitFor();
    assert.equal(await footShown(page), false, "a model with no levels hides the control");
  });

  test("the next reply uses the saved effort, and Model default sends none", async () => {
    const page = await visitCoder();
    await openPicker(page);
    await effortSelect(page).waitFor();
    const saved = effortSaved(page);
    await effortSelect(page).selectOption("high");
    await saved;
    const conversation = (await json(`/api/bots/${coderId}/conversations`, { method: "POST", body: "{}" })).body.id as string;
    const send = async () => {
      await (await fetch(`${base}/api/conversations/${conversation}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "hi" }) })).text();
      const lines = existsSync(codexLog) ? readFileSync(codexLog, "utf8").trim().split("\n") : [];
      return JSON.parse(lines.at(-1)!) as string[];
    };
    assert.deepEqual((await send()).slice(0, 5), ["exec", "-m", "gpt-6.2-sol", "-c", 'model_reasoning_effort="high"']);
    const cleared = effortSaved(page);
    await effortSelect(page).selectOption("");
    await cleared;
    assert.equal((await send()).includes("model_reasoning_effort"), false);
    assert.deepEqual((await send()).slice(0, 3), ["exec", "-m", "gpt-6.2-sol"]);
  });

  test("opening on a long list with the Effort control, and typing in the search, stay fast", async () => {
    const page = await visitCoder();
    const began = Date.now();
    await page.locator("#model-trigger").click();
    await page.waitForFunction((n) => document.querySelectorAll(".mp-row").length >= n && document.querySelector(".mp-foot") !== null, BIG);
    const opened = Date.now() - began;
    const typed = await page.evaluate(async () => {
      const input = document.querySelector<HTMLInputElement>(".mp-search")!;
      const started = performance.now();
      for (const q of ["v", "ve", "ven", "vend", "vendor", "vendor-", "vendor-model-4", "vendor-model-42"]) {
        input.value = q;
        input.dispatchEvent(new Event("input"));
      }
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      return { ms: performance.now() - started, rows: document.querySelectorAll('.mp-row[role="radio"]').length };
    });
    assert.ok(opened < 2000, `opening on ${BIG} models took ${opened}ms`);
    assert.ok(typed.ms < 500, `typing in the search over ${BIG} models took ${Math.round(typed.ms)}ms`);
    console.log(`model picker with Effort, ${BIG} models: open to ${BIG} rows ${opened}ms; 8 keystrokes of search ${Math.round(typed.ms)}ms`);
    assert.equal(typed.rows, 11, "vendor-model-42 and vendor-model-420 to vendor-model-429");
    assert.equal(await footShown(page), true);
  });

  test("on a phone the Effort select is 44px tall and the picker stays within the screen", async () => {
    const page = await visitCoder(phone);
    await page.locator("#model-trigger").tap();
    await effortSelect(page).waitFor();
    assert.equal(Math.round((await effortSelect(page).boundingBox())!.height), 44);
    const foot = (await page.locator(".mp-foot").boundingBox())!;
    assert.ok(foot.x >= 0 && foot.x + foot.width <= 390, "no sideways overflow");
  });

  test("on a phone the popover is a full-width sheet with a 56px rail and 44px rows, and every control in it is 44px", async () => {
    const page = await visit(phone);
    await page.locator("#model-trigger").tap();
    await page.locator(".mp-row").first().waitFor();
    const box = (await page.locator("#model-picker").boundingBox())!;
    assert.equal(Math.round(box.width), 390);
    assert.equal(Math.round((await page.locator(".mp-rail").boundingBox())!.width), 56);
    assert.equal(Math.round((await page.locator(".mp-row").first().boundingBox())!.height), 44);
    const small = await page.evaluate(() =>
      [...document.querySelectorAll("#model-picker .mp-tab, #model-picker input, #model-picker button, #model-picker a, #model-picker select")]
        .filter((e) => e.getBoundingClientRect().width > 1)
        .map((e) => [e.className, Math.round(e.getBoundingClientRect().height)] as const)
        .filter(([, h]) => h < 44),
    );
    assert.deepEqual(small, []);
    await tab(page, "beta").tap();
    await page.locator(".mp-row").nth(10).waitFor();
    assert.equal(await page.locator(".mp-list").evaluate((e) => Math.round(e.getBoundingClientRect().height)), 352, "eight rows of 44px");
  });
});
