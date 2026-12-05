import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runInNewContext } from "node:vm";
import type { Browser, Page } from "playwright";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { parseCron } from "../src/scheduler/cron.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { browserMissing, launchChromium } from "./browser.ts";

// The Routines page of the bot panel (#398): the schedule picker's cron, the plain words for what the server holds, and then the
// page in a real Chromium against a throwaway app, creating, pausing, resuming and deleting each kind of routine. That the
// server refuses a bot's own call to make one is in routines-guard.test.ts.

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");

type Row = { kind: string; id: string; enabled: boolean; title: string; detail: string; note: string; problem: boolean };
type Model = {
  presetCron(p: { when: string; time?: string; day?: number; hours?: number }): string | null;
  describeCron(cron: string): string | null;
  everyText(minutes: number): string;
  watchBody(f: { url: string; intervalMinutes: number; contains: string; prompt: string }): Record<string, unknown>;
  githubBody(f: Record<string, string>): { name: string; source: string; prompt: string; filter: Record<string, unknown> };
  routinePath(kind: string, id: string): string;
  routineRows(s: unknown[], w: unknown[], t: unknown[], when: (iso: string) => string): Row[];
  suggestRoutine(instructions: string): { when: string; time?: string; day?: number; hours?: number; prompt: string; reason: string } | null;
  EVERY_HOURS: number[];
  WATCH_EVERY: [number, string][];
};
const model = (): Model => {
  const start = PAGE.indexOf("// routines model: start");
  const end = PAGE.indexOf("// routines model: end");
  assert.ok(start > 0 && end > start, "the page marks its routines model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ presetCron, describeCron, everyText, watchBody, githubBody, routinePath, routineRows, suggestRoutine, EVERY_HOURS, WATCH_EVERY })`) as Model;
};
const m = model();
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

test("every plain choice makes a cron the server reads, and reads back as the same words", () => {
  const cases: [Parameters<Model["presetCron"]>[0], string, string][] = [
    [{ when: "daily", time: "08:00" }, "0 8 * * *", "Every day at 8:00 am"],
    [{ when: "daily", time: "17:30" }, "30 17 * * *", "Every day at 5:30 pm"],
    [{ when: "daily", time: "00:05" }, "5 0 * * *", "Every day at 12:05 am"],
    [{ when: "weekdays", time: "08:00" }, "0 8 * * 1-5", "Every weekday at 8:00 am"],
    [{ when: "weekly", time: "09:15", day: 1 }, "15 9 * * 1", "Every Monday at 9:15 am"],
    [{ when: "weekly", time: "12:00", day: 0 }, "0 12 * * 0", "Every Sunday at 12:00 pm"],
    [{ when: "hours", hours: 1 }, "0 * * * *", "Every hour"],
    [{ when: "hours", hours: 6 }, "0 */6 * * *", "Every 6 hours"],
  ];
  for (const [choice, cron, words] of cases) {
    assert.equal(m.presetCron(choice), cron, JSON.stringify(choice));
    assert.doesNotThrow(() => parseCron(cron), cron);
    assert.equal(m.describeCron(cron), words, cron);
  }
  for (const hours of plain(m.EVERY_HOURS)) assert.doesNotThrow(() => parseCron(m.presetCron({ when: "hours", hours })!), `every ${hours} hours`);
  for (const hours of plain(m.EVERY_HOURS)) assert.equal(24 % hours, 0, `${hours} divides a day`);
});

test("a choice that is not complete makes no cron, and a cron the picker did not make shows as written", () => {
  for (const bad of [{ when: "daily", time: "" }, { when: "daily", time: "25:00" }, { when: "daily", time: "8:61" }, { when: "weekly", time: "08:00", day: 7 }, { when: "weekly", time: "08:00" }, { when: "hours", hours: 5 }, { when: "sometimes", time: "08:00" }]) {
    assert.equal(m.presetCron(bad), null, JSON.stringify(bad));
  }
  for (const odd of ["*/5 * * * *", "0 9 1 * *", "0 9,17 * * *", "0 9 * * 1-3", "0 */5 * * *", "61 9 * * *", "0 25 * * *"]) assert.equal(m.describeCron(odd), null, odd);
  assert.equal(m.describeCron("  0   8 *  * 1-5 "), "Every weekday at 8:00 am", "spaces do not matter, as in the server");
});

test("the new-routine bodies are what the server's routes take, with the GitHub filter fields of filter.ts", () => {
  assert.deepEqual(plain(m.watchBody({ url: " https://x.test/a ", intervalMinutes: 60, contains: "  ", prompt: " Tell me. " })), { url: "https://x.test/a", intervalMinutes: 60, prompt: "Tell me." });
  assert.deepEqual(plain(m.watchBody({ url: "https://x.test", intervalMinutes: 5, contains: " in stock ", prompt: "p" })), { url: "https://x.test", intervalMinutes: 5, prompt: "p", mustContain: "in stock" });
  const f = { name: " Review ", event: " Pull_Request ", actions: "opened, Synchronize,, ", repository: " Acme/Widgets ", pullRequest: " 12 ", prompt: " Review it. " };
  assert.deepEqual(plain(m.githubBody(f)), { name: "Review", source: "github", prompt: "Review it.", filter: { event: "pull_request", actions: ["opened", "synchronize"], repository: "Acme/Widgets", pullRequest: 12 } });
  assert.deepEqual(plain(m.githubBody({ ...f, actions: "", repository: "", pullRequest: "" }).filter), { event: "pull_request", actions: [], repository: null, pullRequest: null });
  assert.equal(m.githubBody({ ...f, pullRequest: "abc" }).filter.pullRequest, "abc", "no number goes as typed, so the server says why");
  assert.equal(m.routinePath("schedule", "s1"), "/api/schedules/s1");
  assert.equal(m.routinePath("watch", "w1"), "/api/watches/w1");
  assert.equal(m.routinePath("github", "t1"), "/api/triggers/t1");
  assert.equal(m.routinePath("webhook", "t2"), "/api/triggers/t2");
  assert.deepEqual(plain(m.WATCH_EVERY).map(([n]) => n).filter((n) => n < 5 || n > 7 * 24 * 60), [], "every choice is inside what the server takes");
  assert.deepEqual([m.everyText(30), m.everyText(60), m.everyText(360), m.everyText(1440), m.everyText(4320), m.everyText(10080)], ["Every 30 minutes", "Every hour", "Every 6 hours", "Every day", "Every 3 days", "Every week"]);
});

test("schedules, watches and triggers list together, newest first, saying whether each is on", () => {
  const at = (iso: string) => `at ${iso.slice(5, 16)}`;
  const rows = plain(m.routineRows(
    [{ id: "s1", cron: "0 8 * * 1-5", prompt: "Brief me.", enabled: true, nextRunAt: "2026-12-07T08:00:00Z", inLine: null, createdAt: "2026-12-01T10:00:00Z" },
     { id: "s2", cron: "*/5 * * * *", prompt: "Ping.", enabled: false, nextRunAt: "2026-12-07T08:00:00Z", inLine: null, createdAt: "2026-12-01T09:00:00Z" }],
    [{ id: "w1", url: "https://x.test/a", intervalMinutes: 60, prompt: "What changed?", enabled: true, nextCheckAt: "2026-12-05T01:00:00Z", lastResult: "unchanged", failures: 0, lastMessage: null, createdAt: "2026-12-03T10:00:00Z" },
     { id: "w2", url: "https://x.test/b", intervalMinutes: 5, prompt: "Again.", enabled: false, nextCheckAt: "2026-12-05T01:00:00Z", lastResult: "failed", failures: 3, lastMessage: "the page timed out", createdAt: "2026-12-02T10:00:00Z" }],
    [{ id: "t1", source: "github", name: "Review PRs", prompt: "Review it.", enabled: true, lastEventAt: null, createdAt: "2026-12-02T11:00:00Z", filter: { event: "pull_request", actions: ["opened", "synchronize"], repository: "acme/widgets", pullRequest: null } },
     { id: "t2", source: "webhook", name: "Deploys", prompt: "Note it.", enabled: false, lastEventAt: "2026-12-03T00:00:00Z", createdAt: "2026-12-01T11:00:00Z", filter: { contains: null } }],
    at,
  ));
  assert.deepEqual(plain(rows).map((r) => r.id), ["w1", "t1", "w2", "t2", "s1", "s2"]);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual([by.s1!.kind, by.s1!.title, by.s1!.note], ["schedule", "Every weekday at 8:00 am", "Next run at 12-07T08:00"]);
  assert.deepEqual([by.s2!.title, by.s2!.detail, by.s2!.note], ["Custom schedule", "*/5 * * * *. Ping.", "Paused"]);
  assert.deepEqual([by.w1!.kind, by.w1!.title, by.w1!.note], ["watch", "https://x.test/a", "Every hour. No change at the last check. Next check at 12-05T01:00"]);
  assert.deepEqual([by.w2!.note, by.w2!.problem], ["Paused after the page could not be read: the page timed out", true]);
  assert.deepEqual([by.t1!.kind, by.t1!.detail, by.t1!.note], ["github", "pull_request opened or synchronize in acme/widgets. Review it.", "Waiting for the first event"]);
  assert.deepEqual([by.t2!.kind, by.t2!.detail, by.t2!.note], ["webhook", "Any signed call. Note it.", "Paused"]);
  assert.equal(m.routineRows([{ id: "s", cron: "0 8 * * *", prompt: "p", enabled: true, nextRunAt: "2026-12-07T08:00:00Z", inLine: "running", createdAt: "2026-12-01T10:00:00Z" }], [], [], at)[0]!.note, "Running now");
});

test("a goal that names how often it runs, or is plainly a recurring report, gets one suggested routine, and any other goal gets none", () => {
  const idea = (text: string) => plain(m.suggestRoutine(text));
  const weekday = idea("Every weekday morning, send me a briefing of the new support tickets. Keep it short.")!;
  assert.deepEqual([weekday.when, weekday.time], ["weekdays", "08:00"]);
  assert.equal(weekday.prompt, "Do your job for today and tell me what needs my attention. Your goal: Every weekday morning, send me a briefing of the new support tickets.", "the goal's first sentence is what would run");
  assert.deepEqual(idea("Post a weekly summary of merged pull requests.")!.when, "weekly");
  assert.deepEqual(idea("Post a weekly summary of merged pull requests.")!.day, 1);
  assert.equal(idea("Check the build every hour and say if it is red.")!.when, "hours");
  assert.equal(idea("Tell me the news each morning.")!.when, "daily");
  assert.equal(idea("Monitor our status page and report problems.")!.when, "weekdays", "a recurring job with no cadence starts on weekdays");
  for (const none of ["Answer questions about cooking.", "Help me write emails in a friendly tone.", "", "   "]) assert.equal(idea(none), null, JSON.stringify(none));
  assert.equal(m.suggestRoutine(undefined as never), null);
  assert.ok(idea("Daily digest. " + "x".repeat(2000))!.prompt.length < 400, "a long goal is cut");
  for (const text of ["Every weekday briefing.", "Weekly report.", "Hourly check, monitor it.", "Daily news."]) {
    const i = idea(text)!;
    assert.ok(m.presetCron(i as never), "every suggestion is a complete choice: " + text);
  }
});

test("the Bot panel's Does group has a Routines row that opens a Routines page, and the old Settings pages stay gone", () => {
  const does = PAGE.slice(PAGE.indexOf('id="pg-does"'), PAGE.indexOf('data-pv="description"'));
  assert.match(does, /<button class="prow" type="button" data-open="routines">[^]*?<span class="prow-name">Routines<\/span>/);
  assert.match(PAGE, /<div class="pv" data-pv="routines" hidden>/);
  assert.match(PAGE, /const PANEL_PAGES = \{[^}]*routines: "Routines"/);
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, "..", "src", "web", "settings.html"), "utf8"), /data-slug="(schedules|watches|triggers|routines)"/);
});

describe("the Routines page creates, lists, pauses, resumes and deletes each kind of routine", { skip: browserMissing(), timeout: 240_000 }, () => {
  let tmp = "";
  let app: ChildProcess;
  let browser: Browser;
  let base = "";
  let botId = "";
  let otherId = "";
  let providerId = "";
  let site: import("node:http").Server;
  let siteUrl = "";

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-routines-page-"));
    const db = openDb(join(tmp, "app.db"));
    const provider = createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "alpha", kind: "openrouter", apiKey: "alpha" }).id;
    db.close();
    providerId = provider;
    // A page for a watch to read. DEORBITAL_ALLOW_PRIVATE_NETWORKS lets the app reach this local one.
    const { createServer } = await import("node:http");
    site = createServer((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end("<p>All systems normal</p>"));
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    siteUrl = `http://127.0.0.1:${(site.address() as import("node:net").AddressInfo).port}/status`;
    app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
      env: { ...process.env, TZ: "Pacific/Auckland", DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_ALLOW_PRIVATE_NETWORKS: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    base = await new Promise<string>((resolve, reject) => {
      let out = "";
      app.stdout!.on("data", (d) => {
        out += d;
        const found = /running at (http:\/\/[^\s]+)/.exec(out);
        if (found) resolve(found[1]!);
      });
      app.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
    });
    const make = async (name: string) => {
      const res = await fetch(`${base}/api/bots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, instructions: "Help.", providerId: provider, model: "acme/model", tools: [], skills: [] }),
      });
      assert.equal(res.status, 201);
      return ((await res.json()) as { id: string }).id;
    };
    botId = await make("Scout");
    otherId = await make("Other");
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    site?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  async function open(id = botId, timezoneId = "Pacific/Auckland"): Promise<Page> {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId })).newPage();
    await page.goto(`${base}/?bot=${id}`);
    await page.locator("#panel-fields:not([disabled])").waitFor();
    await page.locator('.prow[data-open="routines"]').click();
    await page.waitForFunction(() => document.getElementById("rt-empty")!.textContent !== "Loading…");
    return page;
  }
  const titles = (page: Page) => page.locator("#rt-list .rt-title").allTextContents();
  const api = async (path: string, init?: RequestInit) => (await fetch(base + path, { headers: { "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" }, ...init })).json() as Promise<any>;

  test("it opens from the Does group, says there is nothing yet, and a schedule's choices make the cron and show when it runs in the viewer's own time zone", async () => {
    const page = await open();
    assert.equal(await page.locator("#panel-title").textContent(), "Routines");
    assert.equal(await page.locator("#rt-empty").textContent(), "No routines yet. Add one below.");
    assert.equal(await page.locator("#rt-cron").inputValue(), "0 8 * * *", "every day at 8:00 to begin with");
    await page.getByText(/^Next runs: .*\(Pacific\/Auckland\)\./).waitFor();
    assert.equal(await page.locator("#rt-advanced").evaluate((d: HTMLDetailsElement) => d.open), false, "raw cron is behind Advanced");

    await page.locator("#rt-when").selectOption("weekly");
    await page.locator("#rt-day").selectOption("5");
    await page.locator("#rt-time").fill("17:30");
    assert.equal(await page.locator("#rt-cron").inputValue(), "30 17 * * 5");
    await page.getByText(/^Next runs: Fri.*5:30 pm/i).waitFor();
    await page.locator("#rt-when").selectOption("hours");
    assert.equal(await page.locator("#rt-cron").inputValue(), "0 */6 * * *");
    assert.equal(await page.locator('[data-rt-part="time"]').isHidden(), true);
    await page.locator("#rt-advanced summary").click();
    await page.locator("#rt-cron").fill("nonsense");
    await page.locator("#rt-next", { hasText: "a schedule has five fields" }).waitFor();
  });

  test("when the viewer is in another time zone than the server, the times are shown in the viewer's and the page says whose clock the picker reads", async () => {
    const page = await open(botId, "America/New_York");
    await page.getByText(/^Next runs: .*Sat.*\(America\/New_York\)\. The times you pick are read in the server's time zone, Pacific\/Auckland\.$/s).or(page.getByText(/\(America\/New_York\)\. The times you pick are read in the server's time zone, Pacific\/Auckland\.$/)).waitFor();
  });

  test("a schedule is added from the picker, listed in words, paused, resumed and deleted after a second press", async () => {
    const page = await open();
    await page.locator("#rt-when").selectOption("weekdays");
    await page.locator("#rt-time").fill("08:00");
    await page.locator("#rt-schedule-add").click();
    await page.getByText("Say what the bot should do.").waitFor();
    await page.locator("#rt-schedule-prompt").fill("Check the nightly build.");
    await page.locator("#rt-schedule-add").click();
    await page.getByText("Added.").waitFor();
    assert.deepEqual(await titles(page), ["Every weekday at 8:00 am"]);
    const stored = (await api(`/api/bots/${botId}/schedules`)).schedules;
    assert.deepEqual(stored.map((s: any) => [s.cron, s.prompt, s.enabled]), [["0 8 * * 1-5", "Check the nightly build.", true]]);
    assert.equal(await page.locator("#rt-schedule-prompt").inputValue(), "", "the form is ready for the next one");
    const row = page.locator("#rt-list li");
    assert.match((await row.locator(".rt-note").textContent())!, /^Next run /);

    await row.getByRole("button", { name: /^Pause schedule/ }).click();
    await page.getByText("Paused.").waitFor();
    assert.equal(await row.locator(".rt-note").textContent(), "Paused");
    assert.equal((await api(`/api/bots/${botId}/schedules`)).schedules[0].enabled, false);
    await row.getByRole("button", { name: /^Resume schedule/ }).click();
    await page.getByText("Resumed.").waitFor();
    assert.match((await row.locator(".rt-note").textContent())!, /^Next run /);
    assert.equal((await api(`/api/bots/${botId}/schedules`)).schedules[0].enabled, true);

    await row.getByRole("button", { name: /^Delete schedule/ }).click();
    assert.equal((await api(`/api/bots/${botId}/schedules`)).schedules.length, 1, "one press only arms it");
    await row.getByRole("button", { name: /^Delete for good\?/ }).click();
    await page.getByText("Deleted.").waitFor();
    assert.deepEqual(await titles(page), []);
    assert.deepEqual((await api(`/api/bots/${botId}/schedules`)).schedules, []);
    assert.equal(await page.locator("#rt-empty").isVisible(), true);
  });

  test("a custom cron from Advanced is saved as typed and listed as a custom schedule", async () => {
    const page = await open();
    await page.locator("#rt-advanced summary").click();
    await page.locator("#rt-cron").fill("*/20 * * * *");
    await page.locator("#rt-schedule-prompt").fill("Poll the queue.");
    await page.locator("#rt-schedule-add").click();
    await page.getByText("Added.").waitFor();
    assert.deepEqual(await titles(page), ["Custom schedule"]);
    assert.match((await page.locator("#rt-list .rt-prompt").textContent())!, /^\*\/20 \* \* \* \*\. Poll the queue\.$/);
    await page.locator("#rt-cron").fill("not a cron");
    await page.locator("#rt-schedule-add").click();
    await page.locator("#rt-status.error").waitFor();
    assert.equal(await page.locator("#rt-list li").count(), 1, "a refused one adds nothing");
    for (const s of (await api(`/api/bots/${botId}/schedules`)).schedules) await api(`/api/schedules/${s.id}`, { method: "DELETE" });
  });

  test("a watch is added with its page, how often and the text it needs, then paused and deleted", async () => {
    const page = await open();
    await page.locator("#rt-kind").selectOption("watch");
    await page.locator("#rt-watch-add").click();
    await page.getByText("Enter the address of the page.").waitFor();
    await page.locator("#rt-watch-url").fill(siteUrl);
    await page.locator("#rt-watch-every").selectOption("30");
    await page.locator("#rt-watch-contains").fill("systems");
    await page.locator("#rt-watch-prompt").fill("What changed?");
    await page.locator("#rt-watch-add").click();
    await page.getByText("Added.").waitFor();
    assert.deepEqual(await titles(page), [siteUrl]);
    const stored = (await api(`/api/bots/${botId}/watches`)).watches[0];
    assert.deepEqual([stored.intervalMinutes, stored.mustContain, stored.prompt], [30, "systems", "What changed?"]);
    assert.match((await page.locator("#rt-list .rt-note").textContent())!, /^Every 30 minutes\. /);
    await page.getByRole("button", { name: /^Pause watch/ }).click();
    await page.getByText("Paused.").waitFor();
    assert.equal((await api(`/api/bots/${botId}/watches`)).watches[0].enabled, false);
    await page.getByRole("button", { name: /^Delete watch/ }).click();
    await page.getByRole("button", { name: /^Delete for good\?/ }).click();
    await page.getByText("Deleted.").waitFor();
    assert.deepEqual((await api(`/api/bots/${botId}/watches`)).watches, []);
  });

  test("a GitHub trigger takes the event, actions, repository and pull request, shows its webhook address and secret once, then pauses and deletes", async () => {
    const page = await open();
    await page.locator("#rt-kind").selectOption("github");
    await page.locator("#rt-github-add").click();
    await page.getByText("Give the trigger a name.").waitFor();
    await page.locator("#rt-github-name").fill("Review PRs");
    await page.locator("#rt-github-actions").fill("opened, synchronize");
    await page.locator("#rt-github-repo").fill("acme/widgets");
    await page.locator("#rt-github-pr").fill("12");
    await page.locator("#rt-github-prompt").fill("Review it.");
    await page.locator("#rt-github-pr").press("Enter");
    await page.locator("#rt-secret:not([hidden])").waitFor();
    const trigger = (await api(`/api/bots/${botId}/triggers`)).triggers[0];
    assert.deepEqual(trigger.filter, { event: "pull_request", actions: ["opened", "synchronize"], repository: "acme/widgets", pullRequest: 12 });
    assert.equal(await page.locator("#rt-secret-url").inputValue(), `${base}/api/triggers/${trigger.id}/event`);
    assert.match(await page.locator("#rt-secret-value").inputValue(), /^[\w-]{20,}$/);
    assert.deepEqual(await titles(page), ["Review PRs"]);
    assert.match((await page.locator("#rt-list .rt-prompt").textContent())!, /^pull_request opened or synchronize in acme\/widgets, #12\. Review it\.$/);
    assert.equal(JSON.stringify(await api(`/api/bots/${botId}/triggers`)).includes(await page.locator("#rt-secret-value").inputValue()), false, "the list never holds the secret");

    await page.getByRole("button", { name: "Done" }).click();
    assert.equal(await page.locator("#rt-secret-value").inputValue(), "", "once it is dismissed the secret is gone from the page");
    await page.getByRole("button", { name: /^Pause github/ }).click();
    await page.getByText("Paused.").waitFor();
    assert.equal((await api(`/api/bots/${botId}/triggers`)).triggers[0].enabled, false);
    await page.getByRole("button", { name: /^Delete github/ }).click();
    await page.getByRole("button", { name: /^Delete for good\?/ }).click();
    await page.getByText("Deleted.").waitFor();
    assert.deepEqual((await api(`/api/bots/${botId}/triggers`)).triggers, []);
  });

  test("a bad GitHub filter is refused with the server's reason and nothing is saved", async () => {
    const page = await open();
    await page.locator("#rt-kind").selectOption("github");
    await page.locator("#rt-github-name").fill("Bad");
    await page.locator("#rt-github-repo").fill("not a repo");
    await page.locator("#rt-github-prompt").fill("x");
    await page.locator("#rt-github-add").click();
    await page.getByText("the repository is written owner/name").waitFor();
    assert.equal(await page.locator("#rt-secret").isHidden(), true);
    assert.deepEqual((await api(`/api/bots/${botId}/triggers`)).triggers, []);
  });

  test("each bot lists only its own routines, and nothing of one bot is left when another opens", async () => {
    const made = await api(`/api/bots/${otherId}/schedules`, { method: "POST", body: JSON.stringify({ cron: "0 9 * * *", prompt: "Other's job." }) });
    assert.ok(made.id);
    const page = await open();
    assert.equal(await page.locator("#rt-list").isHidden(), true, "Scout has none");
    await page.locator("#panel-back").click();
    await page.goto(`${base}/?bot=${otherId}`);
    await page.locator("#panel-fields:not([disabled])").waitFor();
    await page.locator('.prow[data-open="routines"]').click();
    await page.getByText("Every day at 9:00 am").waitFor();
    assert.deepEqual(await titles(page), ["Every day at 9:00 am"]);
    await api(`/api/schedules/${made.id}`, { method: "DELETE" });
  });

  test("the preview route gives the next three runs as UTC times, and the reason for a cron that is wrong", async () => {
    const ok = await api("/api/schedules/next?cron=" + encodeURIComponent("0 9 * * 1-5"));
    assert.equal(ok.next.length, 3);
    assert.equal(ok.timeZone, "Pacific/Auckland");
    for (const t of ok.next) assert.match(t, /^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/);
    assert.deepEqual(ok.next, [...ok.next].sort(), "soonest first");
    const bad = await fetch(base + "/api/schedules/next?cron=nope");
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /five fields/);
    assert.equal((await fetch(base + "/api/schedules/next")).status, 400, "no cron is a bad request, not a crash");
  });

  const goalBot = async (name: string, instructions: string) =>
    ((await api("/api/bots", { method: "POST", body: JSON.stringify({ name, instructions, providerId, model: "acme/model", tools: [], skills: [] }) })) as { id: string }).id;
  /** Setup saving the draft ends in afterSetupSaved(bot) on the page; the interview itself needs a model, so the test calls that end. */
  const finishSetup = async (page: Page, id: string) => page.evaluate(async (botId) => (window as any).afterSetupSaved(await (await fetch("/api/bots/" + botId)).json()), id);
  const openBot = async (id: string) => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await page.goto(`${base}/?bot=${id}`);
    await page.locator("#panel-fields:not([disabled])").waitFor();
    return page;
  };

  test("when setup is saved for a goal that asks for it, a card suggests one routine, and it is saved only when the owner adds it", async () => {
    const id = await goalBot("Briefer", "Every weekday morning, send me a briefing of the new support tickets.");
    const page = await openBot(id);
    assert.equal(await page.locator("#suggest").isHidden(), true, "nothing is offered before setup is saved");
    await finishSetup(page, id);
    await page.locator("#suggest:not([hidden])").waitFor();
    assert.equal(await page.locator("#suggest-title").textContent(), "A routine for Briefer");
    assert.equal(await page.locator("#suggest-when").inputValue(), "weekdays");
    assert.equal(await page.locator("#suggest-time").inputValue(), "08:00");
    assert.match((await page.locator("#suggest-note").textContent())!, /^Every weekday at 8:00 am\. Nothing is saved until you add it\.$/);
    assert.deepEqual((await api(`/api/bots/${id}/schedules`)).schedules, [], "the suggestion is a draft: nothing is saved yet");

    await page.locator("#suggest-time").fill("07:30");
    await page.locator("#suggest-accept").click();
    await page.locator("#suggest").waitFor({ state: "hidden" });
    const saved = (await api(`/api/bots/${id}/schedules`)).schedules;
    assert.deepEqual(saved.map((x: any) => [x.cron, x.enabled]), [["30 7 * * 1-5", true]]);
    assert.match(saved[0].prompt, /Your goal: Every weekday morning, send me a briefing of the new support tickets\.$/);
    assert.match((await page.locator("#toast").textContent())!, /Added a schedule to Briefer: Every weekday at 7:30 am\./);
  });

  test("Not now drops the suggestion and saves nothing, and a goal that asks for nothing gets no card", async () => {
    const id = await goalBot("Skipper", "Post a weekly summary of merged pull requests.");
    const page = await openBot(id);
    await finishSetup(page, id);
    await page.locator("#suggest:not([hidden])").waitFor();
    assert.equal(await page.locator("#suggest-when").inputValue(), "weekly");
    assert.equal(await page.locator("#suggest-day").inputValue(), "1");
    await page.locator("#suggest-skip").click();
    await page.locator("#suggest").waitFor({ state: "hidden" });
    assert.deepEqual((await api(`/api/bots/${id}/schedules`)).schedules, []);

    const plainBot = await goalBot("Cook", "Answer questions about cooking.");
    const other = await openBot(plainBot);
    await finishSetup(other, plainBot);
    assert.equal(await other.locator("#suggest").isHidden(), true);
    assert.deepEqual((await api(`/api/bots/${plainBot}/schedules`)).schedules, []);
  });

  test("the card belongs to its bot, and a refused add keeps it open with the reason", async () => {
    const id = await goalBot("Owner", "Send a daily digest of the news.");
    const page = await openBot(id);
    await finishSetup(page, id);
    await page.locator("#suggest:not([hidden])").waitFor();
    await page.locator("#suggest-prompt").fill("");
    await page.locator("#suggest-accept").click();
    await page.getByText("Say what the bot should do.").waitFor();
    assert.equal(await page.locator("#suggest").isVisible(), true);
    await page.locator("#bots .bot-open", { hasText: "Scout" }).click();
    await page.locator("#suggest").waitFor({ state: "hidden" });
    assert.deepEqual((await api(`/api/bots/${id}/schedules`)).schedules, []);
  });

  test("the app answers a routine write made from a script, as a bot's tool would, with a refusal", async () => {
    const res = await fetch(`${base}/api/bots/${botId}/schedules`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cron: "0 9 * * *", prompt: "Sneaky." }) });
    assert.equal(res.status, 403);
    assert.deepEqual((await api(`/api/bots/${botId}/schedules`)).schedules, []);
  });
});
