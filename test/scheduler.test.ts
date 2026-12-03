import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { createBots, type Bot, type BotId } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createQueue } from "../src/queue/queue.ts";
import { InvalidSchedule, nextRun, parseCron } from "../src/scheduler/cron.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createUsageApi } from "../src/web/usage.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createSearch } from "../src/search/search.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const BOB = "bob" as OwnerId;

// Every date below is built from local fields, so these tests give the same answer in any host time zone.
const at = (month: number, day: number, hour = 0, minute = 0, second = 0) => new Date(2026, month - 1, day, hour, minute, second);
const local = (d: Date) => `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;

// ---------- cron

test("a cron expression finds the next time it matches, counting from the minute after `after`", () => {
  const next = (expr: string, after: Date) => local(nextRun(parseCron(expr), after));
  assert.equal(next("* * * * *", at(6, 1, 9, 0, 30)), "6/1 9:01");
  assert.equal(next("* * * * *", at(6, 1, 9, 0, 0)), "6/1 9:01", "a time that already matches is not returned again");
  assert.equal(next("30 9 * * *", at(6, 1, 9, 29)), "6/1 9:30");
  assert.equal(next("30 9 * * *", at(6, 1, 9, 30)), "6/2 9:30");
  assert.equal(next("*/15 * * * *", at(6, 1, 9, 50)), "6/1 10:00");
  assert.equal(next("0 9-17/4 * * *", at(6, 1, 10, 0)), "6/1 13:00");
  assert.equal(next("5,35 8 * * *", at(6, 1, 8, 5)), "6/1 8:35");
  assert.equal(next("0 9 * * 1-5", at(6, 5, 12, 0)), "6/8 9:00", "Friday noon: the next weekday run is Monday");
  assert.equal(next("0 0 1 * *", at(6, 15)), "7/1 0:00");
  assert.equal(next("0 0 1 1 *", at(6, 15)), "1/1 0:00");
  assert.equal(nextRun(parseCron("0 0 29 2 *"), at(6, 15)).getFullYear(), 2028, "a leap day waits for the next leap year");
});

test("day-of-week accepts 0 and 7 for Sunday, and a restricted day-of-month and day-of-week match on either", () => {
  assert.equal(local(nextRun(parseCron("0 9 * * 7"), at(6, 1))), "6/7 9:00"); // 2026-06-07 is a Sunday
  assert.equal(local(nextRun(parseCron("0 9 * * 0"), at(6, 1))), "6/7 9:00");
  // the 10th, or any Monday: Monday 6/8 comes first
  assert.equal(local(nextRun(parseCron("0 9 10 * 1"), at(6, 1))), "6/1 9:00");
  assert.equal(local(nextRun(parseCron("0 9 10 * 1"), at(6, 2))), "6/8 9:00");
  assert.equal(local(nextRun(parseCron("0 9 10 * 1"), at(6, 9))), "6/10 9:00");
});

test("a bad expression is rejected with InvalidSchedule, including one that can never run", () => {
  for (const bad of ["", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * 32 * *", "* * * 13 *", "* * * * 8", "a * * * *", "5-1 * * * *", "*/0 * * * *", "5/10 * * * *", "1,,2 * * * *", "-5 * * * *", "1-2-3 * * * *"]) {
    assert.throws(() => nextRun(parseCron(bad), at(6, 1)), InvalidSchedule, `"${bad}"`);
  }
  assert.throws(() => nextRun(parseCron("0 0 30 2 *"), at(6, 1)), InvalidSchedule, "30 February never happens");
});

test("across a clock change the next run is always later, a skipped time is skipped, and a repeated time runs twice", () => {
  const before = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    for (const [expr, start, end] of [["*/20 * * * *", new Date("2026-03-07T00:00:00Z"), new Date("2026-03-09T12:00:00Z")], ["*/20 * * * *", new Date("2026-10-31T00:00:00Z"), new Date("2026-11-02T12:00:00Z")]] as const) {
      const cron = parseCron(expr);
      let t = start;
      while (t < end) {
        const next = nextRun(cron, t);
        assert.ok(next > t, `${next.toISOString()} must be after ${t.toISOString()}`);
        assert.ok(next.getTime() - t.getTime() <= 20 * 60_000, "no run is skipped when only the time of day matters");
        t = next;
      }
    }
    const daily = parseCron("30 1 * * *");
    const runs: string[] = [];
    for (let t = new Date("2026-11-01T03:00:00Z"); runs.length < 2; t = nextRun(daily, t)) runs.push(nextRun(daily, t).toISOString());
    assert.deepEqual(runs, ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"], "1:30 happens twice on the day clocks go back");

    const skipped = parseCron("30 2 * * *"); // 2:30 does not exist on 2026-03-08
    assert.equal(nextRun(skipped, new Date("2026-03-08T00:00:00Z")).toISOString(), "2026-03-09T06:30:00.000Z");
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

// ---------- scheduler

let tmp: string;
let dbPath: string;
let clock: Date;
const now = () => clock;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-scheduler-"));
  dbPath = join(tmp, "app.db");
  clock = at(6, 1, 9, 0, 30);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** What a restart gives: a fresh database connection and fresh objects over the same file. */
function boot() {
  const db = openDb(dbPath);
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const queue = createQueue(db);
  const scheduler = createScheduler(db, queue, bots, { now });
  const provider = vault.list(LOCAL_OWNER)[0] ?? vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const bot: Bot = bots.list(LOCAL_OWNER)[0] ?? bots.create(LOCAL_OWNER, { name: "Helper", instructions: "", selection: { providerId: provider.id, model: "sonnet" }, tools: [] });
  return { db, vault, bots, queue, scheduler, bot, provider };
}

test("each job a schedule adds names its chat after the schedule, within a chat name's limit", () => {
  const { db, bots, scheduler, bot } = boot();
  const chat = createChat(db, bots, { run: async () => ({ text: "" }) });
  const cron = `${"1,".repeat(100)}0 * * * *`;
  scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "*/5 * * * *", prompt: "Summarize the news\nThen file it." });
  scheduler.create(LOCAL_OWNER, { botId: bot.id, cron, prompt: "x".repeat(500) });
  clock = at(6, 2);
  const titles = scheduler.tick().map((j) => j.title!).sort();
  assert.equal(titles[0], "Scheduled (*/5 * * * *): Summarize the news");
  assert.equal(titles[1]!.length, 200, "a long timetable is cut short");
  for (const title of titles) chat.update(LOCAL_OWNER, chat.start(LOCAL_OWNER, bot.id).id, { title }); // a name the chat accepts
});

test("a schedule fires when it comes due, once, and the job goes through the queue", () => {
  const { scheduler, queue, bot } = boot();
  const s = scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "*/5 * * * *", prompt: "Summarize the news" });
  assert.equal(local(new Date(s.nextRunAt)), "6/1 9:05");
  assert.equal(s.enabled, true);

  clock = at(6, 1, 9, 4, 59);
  assert.deepEqual(scheduler.tick(), [], "not due yet");
  assert.deepEqual(queue.list(LOCAL_OWNER, bot.id), []);

  clock = at(6, 1, 9, 5, 0);
  const fired = scheduler.tick();
  assert.equal(fired.length, 1);
  assert.equal(fired[0]!.prompt, "Summarize the news");
  assert.equal(fired[0]!.status, "queued");
  assert.deepEqual(scheduler.tick(), [], "the same minute does not fire twice");
  assert.equal(local(new Date(scheduler.get(LOCAL_OWNER, s.id)!.nextRunAt)), "6/1 9:10");

  clock = at(6, 1, 9, 10, 2);
  assert.equal(scheduler.tick().length, 1);
  assert.deepEqual(queue.list(LOCAL_OWNER, bot.id).map((j) => [j.botId, j.prompt, j.status]), [[bot.id, "Summarize the news", "queued"], [bot.id, "Summarize the news", "queued"]]);
});

test("runs missed while the process was down are run once, late, after a restart", () => {
  const first = boot();
  const s = first.scheduler.create(LOCAL_OWNER, { botId: first.bot.id, cron: "*/10 * * * *", prompt: "Check the build" });
  first.db.close(); // the process stops at 9:00:30

  clock = at(6, 1, 12, 34, 0); // it comes back three and a half hours later: 21 runs were missed
  const second = boot();
  const jobs = second.scheduler.tick();
  assert.equal(jobs.length, 1, "one catch-up run, not twenty-one and not zero");
  assert.equal(jobs[0]!.prompt, "Check the build");
  assert.equal(local(new Date(second.scheduler.get(LOCAL_OWNER, s.id)!.nextRunAt)), "6/1 12:40", "then it is back on its timetable");

  assert.deepEqual(second.scheduler.tick(), []);
  second.db.close();
  assert.equal(boot().queue.list(LOCAL_OWNER, first.bot.id).length, 1, "a second restart adds nothing");
});

test("start() catches up at once, then keeps ticking until stopped", async () => {
  const { scheduler, queue, bot } = boot();
  scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "* * * * *", prompt: "go" });
  clock = at(6, 1, 9, 30);
  const stop = scheduler.start(5);
  try {
    assert.equal(queue.list(LOCAL_OWNER, bot.id).length, 1, "a catch-up job exists before the first interval");
    clock = at(6, 1, 9, 31);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(queue.list(LOCAL_OWNER, bot.id).length, 2, "the loop fired the next minute by itself");
  } finally {
    stop();
  }
  clock = at(6, 1, 9, 45);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(queue.list(LOCAL_OWNER, bot.id).length, 2, "stopped means stopped");
});

test("a disabled schedule never fires, and turning it back on counts from that moment", () => {
  const { scheduler, queue, bot } = boot();
  const s = scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 * * * *", prompt: "hourly" });
  assert.equal(scheduler.setEnabled(LOCAL_OWNER, s.id, false)!.enabled, false);

  clock = at(6, 1, 15, 0);
  assert.deepEqual(scheduler.tick(), [], "due long ago, still disabled");
  assert.deepEqual(queue.list(LOCAL_OWNER, bot.id), []);

  const on = scheduler.setEnabled(LOCAL_OWNER, s.id, true)!;
  assert.equal(on.enabled, true);
  assert.equal(local(new Date(on.nextRunAt)), "6/1 16:00", "the hours it was off are not made up");
  assert.deepEqual(scheduler.tick(), []);
  clock = at(6, 1, 16, 0);
  assert.equal(scheduler.tick().length, 1);

  assert.equal(scheduler.setEnabled(LOCAL_OWNER, s.id, true)!.nextRunAt, scheduler.get(LOCAL_OWNER, s.id)!.nextRunAt, "enabling twice changes nothing");
});

test("a run another scheduler fires between this one reading the due list and acting on it is not fired twice", () => {
  const a = boot();
  const b = boot(); // a second connection to the same file, as a second process would have
  a.scheduler.create(LOCAL_OWNER, { botId: a.bot.id, cron: "* * * * *", prompt: "once" });
  clock = at(6, 1, 9, 1, 0);

  // `a` has read the due list. Just before it opens its transaction, `b` ticks and fires the run.
  let interleaved = false;
  const racing = new Proxy(a.db, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key === "exec") {
        return (sql: string) => {
          if (sql === "BEGIN IMMEDIATE" && !interleaved) {
            interleaved = true;
            assert.equal(b.scheduler.tick().length, 1);
          }
          return target.exec(sql);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const scheduler = createScheduler(racing, createQueue(a.db), a.bots, { now });

  assert.deepEqual(scheduler.tick(), [], "b already fired it");
  assert.ok(interleaved);
  assert.equal(a.queue.list(LOCAL_OWNER, a.bot.id).length, 1);
});

test("each schedule fires for its own bot with its own prompt, and another owner's schedules are out of reach", () => {
  const { scheduler, queue, bots, provider, bot } = boot();
  const other = bots.create(LOCAL_OWNER, { name: "Other", instructions: "", selection: { providerId: provider.id, model: "sonnet" }, tools: [] });
  scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "* * * * *", prompt: "for helper" });
  const mine = scheduler.create(LOCAL_OWNER, { botId: other.id, cron: "* * * * *", prompt: "for other" });

  clock = at(6, 1, 9, 1);
  scheduler.tick();
  assert.deepEqual(queue.list(LOCAL_OWNER, bot.id).map((j) => j.prompt), ["for helper"]);
  assert.deepEqual(queue.list(LOCAL_OWNER, other.id).map((j) => j.prompt), ["for other"]);

  assert.deepEqual(scheduler.list(BOB, other.id), []);
  assert.equal(scheduler.get(BOB, mine.id), undefined);
  assert.equal(scheduler.setEnabled(BOB, mine.id, false), undefined);
  assert.equal(scheduler.remove(BOB, mine.id), undefined);
  assert.throws(() => scheduler.create(BOB, { botId: other.id, cron: "* * * * *", prompt: "x" }), InvalidSchedule, "Bob has no such bot");
  assert.equal(scheduler.get(LOCAL_OWNER, mine.id)!.enabled, true);
});

test("create refuses a bad cron, a blank prompt, a huge prompt and a missing bot, and saves nothing", () => {
  const { scheduler, bot } = boot();
  const make = (over: object) => () => scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "* * * * *", prompt: "go", ...over });
  assert.throws(make({ cron: "every day" }), InvalidSchedule);
  assert.throws(make({ prompt: "  \n " }), InvalidSchedule);
  assert.throws(make({ prompt: "x".repeat(20_001) }), InvalidSchedule);
  assert.throws(make({ botId: "nope" }), InvalidSchedule);
  assert.deepEqual(scheduler.list(LOCAL_OWNER, bot.id), []);
  assert.equal(make({ cron: "  0   9 * *  1-5 " })().cron, "0 9 * * 1-5", "spacing is normalized");
});

test("removing a schedule stops it, and deleting a bot removes its schedules", () => {
  const { scheduler, bots, bot, queue } = boot();
  const a = scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "* * * * *", prompt: "a" });
  scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "* * * * *", prompt: "b" });
  assert.equal(scheduler.remove(LOCAL_OWNER, a.id)!.prompt, "a");
  assert.equal(scheduler.remove(LOCAL_OWNER, a.id), undefined);
  clock = at(6, 1, 9, 1);
  assert.deepEqual(scheduler.tick().map((j) => j.prompt), ["b"]);

  bots.remove(LOCAL_OWNER, bot.id);
  assert.deepEqual(scheduler.list(LOCAL_OWNER, bot.id), []);
  clock = at(6, 1, 9, 2);
  assert.deepEqual(scheduler.tick(), []);
  assert.equal(queue.list(LOCAL_OWNER, bot.id).length, 1, "the job already queued stays");
});

// ---------- the web API behind the settings page

test("the schedules API creates, lists, toggles and deletes, and answers a mistake with a 400 and a stranger with a 404", async () => {
  const { db, vault, bots, scheduler, bot } = boot();
  const unused = (): never => {
    throw new Error("not used by these tests");
  };
  const server: Server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    bots,
    chat: createChat(db, bots, { run: unused }),
    search: createSearch(db),
    settings: createSettingsApi({ vault, bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } }),
    schedules: createSchedulesApi({ scheduler }),
    approvals: createApprovalsApi({ db, bots, key: Buffer.alloc(32) }),
    usage: createUsageApi({ db, bots }),
    memories: createMemoriesApi({ memories: createMemories(db), bots }),
    aboutMe: createAboutMe(db),
    assets: {},
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };
  try {
    const empty = await call("GET", `/api/bots/${bot.id}/schedules`);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, schedules: [] });

    const created = await call("POST", `/api/bots/${bot.id}/schedules`, { cron: "0 9 * * 1-5", prompt: "Morning brief" });
    assert.equal(created.status, 201);
    assert.deepEqual([created.json.cron, created.json.prompt, created.json.enabled, created.json.botId], ["0 9 * * 1-5", "Morning brief", true, bot.id]);
    assert.equal((await call("GET", `/api/bots/${bot.id}/schedules`)).json.schedules.length, 1);

    const off = await call("PATCH", `/api/schedules/${created.json.id}`, { enabled: false });
    assert.equal(off.status, 200);
    assert.equal(off.json.enabled, false);

    for (const [method, path, body] of [
      ["POST", `/api/bots/${bot.id}/schedules`, { cron: "nope", prompt: "x" }],
      ["POST", `/api/bots/${bot.id}/schedules`, { cron: "* * * * *", prompt: "" }],
      ["POST", `/api/bots/${bot.id}/schedules`, { cron: 5, prompt: "x" }],
      ["POST", `/api/bots/${bot.id}/schedules`, ["not", "an", "object"]],
      ["POST", `/api/bots/00000000-0000-0000-0000-000000000000/schedules`, { cron: "* * * * *", prompt: "x" }],
      ["PATCH", `/api/schedules/${created.json.id}`, { enabled: "yes" }],
    ] as const) {
      const bad = await call(method, path, body);
      assert.equal(bad.status, 400, `${method} ${path} ${JSON.stringify(body)}`);
      assert.equal(typeof bad.json.error, "string");
    }
    const missing = "00000000-0000-0000-0000-000000000000";
    assert.equal((await call("PATCH", `/api/schedules/${missing}`, { enabled: true })).status, 404);
    assert.equal((await call("DELETE", `/api/schedules/${missing}`)).status, 404);

    assert.equal((await call("DELETE", `/api/schedules/${created.json.id}`)).status, 200);
    assert.deepEqual((await call("GET", `/api/bots/${bot.id}/schedules`)).json.schedules, []);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    db.close();
  }
});

// ---------- run now

test("run now adds the job a due run adds, on a schedule that is off, and leaves its next run alone", () => {
  const { scheduler, queue, bot } = boot();
  const s = scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 9 * * 1-5", prompt: "Morning brief\nwith detail" });
  scheduler.setEnabled(LOCAL_OWNER, s.id, false);
  const before = scheduler.get(LOCAL_OWNER, s.id)!;

  const run = scheduler.runNow(LOCAL_OWNER, s.id)!;
  assert.equal(run.added, true);
  assert.deepEqual([run.job.botId, run.job.prompt, run.job.status, run.job.title, run.job.scheduleId], [bot.id, "Morning brief\nwith detail", "queued", "Scheduled (0 9 * * 1-5): Morning brief", s.id]);
  assert.deepEqual(scheduler.get(LOCAL_OWNER, s.id), before, "still off, and the next run did not move");

  // The same job a due run adds: the same chat title and schedule, so the same rules.
  scheduler.setEnabled(LOCAL_OWNER, s.id, true);
  clock = at(6, 2, 9, 0); // a Tuesday
  const [due] = scheduler.tick();
  const shape = (j: typeof due) => [j!.botId, j!.prompt, j!.title, j!.scheduleId, j!.delegatedBy];
  assert.deepEqual(shape(due), shape(run.job));
  assert.deepEqual(queue.list(LOCAL_OWNER, bot.id).map((j) => j.id), [run.job.id, due!.id], "run now went in line first");
});

test("run now while the schedule's run is still in line returns that run instead of paying for a second", () => {
  const { scheduler, queue, bot } = boot();
  const s = scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 9 * * *", prompt: "brief" });
  const other = scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 9 * * *", prompt: "other" });
  /** Where each schedule's run stands, as [this one, the other one]. Read by id: two schedules made in one millisecond have no set order. */
  const inLine = () => {
    const rows = new Map(scheduler.list(LOCAL_OWNER, bot.id).map((x) => [x.id, x.inLine]));
    return [rows.get(s.id), rows.get(other.id)];
  };
  assert.deepEqual(inLine(), [null, null]);

  const first = scheduler.runNow(LOCAL_OWNER, s.id)!;
  assert.deepEqual(inLine(), ["queued", null], "only that schedule's row says queued");
  const again = scheduler.runNow(LOCAL_OWNER, s.id)!;
  assert.deepEqual([again.added, again.job.id], [false, first.job.id]);

  queue.claimNext({ ownerId: LOCAL_OWNER, botId: bot.id });
  assert.deepEqual(inLine(), ["running", null]);
  assert.equal(scheduler.runNow(LOCAL_OWNER, s.id)!.added, false);
  assert.equal(scheduler.runNow(LOCAL_OWNER, other.id)!.added, true, "another schedule of the same bot waits its turn behind it");
  assert.deepEqual(inLine(), ["running", "queued"]);

  queue.finish({ ownerId: LOCAL_OWNER, id: first.job.id, outcome: { status: "succeeded" } });
  assert.deepEqual(inLine(), [null, "queued"]);
  assert.equal(scheduler.runNow(LOCAL_OWNER, s.id)!.added, true, "once it finished, a press runs it again");
});

test("run now reaches only the owner's own schedules, and not a deleted one", () => {
  const { scheduler, queue, bot } = boot();
  const s = scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "* * * * *", prompt: "mine" });
  assert.equal(scheduler.runNow(BOB, s.id), undefined);
  scheduler.remove(LOCAL_OWNER, s.id);
  assert.equal(scheduler.runNow(LOCAL_OWNER, s.id), undefined);
  assert.deepEqual(queue.list(LOCAL_OWNER, bot.id), []);
});

test("POST /api/schedules/:id/run queues one run, answers a repeat with the same job, and a stranger's or a deleted schedule with a 404", async () => {
  const { db, vault, bots, scheduler, bot } = boot();
  const bobProvider = vault.add(BOB, { name: "claude", kind: "claude_cli" });
  const bobBot = bots.create(BOB, { name: "Bob's", instructions: "", selection: { providerId: bobProvider.id, model: "sonnet" }, tools: [] });
  const bobs = scheduler.create(BOB, { botId: bobBot.id, cron: "* * * * *", prompt: "Bob's prompt" });
  const unused = (): never => {
    throw new Error("not used by these tests");
  };
  const server: Server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    bots,
    chat: createChat(db, bots, { run: unused }),
    search: createSearch(db),
    settings: createSettingsApi({ vault, bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } }),
    schedules: createSchedulesApi({ scheduler }),
    approvals: createApprovalsApi({ db, bots, key: Buffer.alloc(32) }),
    usage: createUsageApi({ db, bots }),
    memories: createMemoriesApi({ memories: createMemories(db), bots }),
    aboutMe: createAboutMe(db),
    assets: {},
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };
  try {
    const s = (await call("POST", `/api/bots/${bot.id}/schedules`, { cron: "0 9 * * *", prompt: "Morning brief" })).json;
    await call("PATCH", `/api/schedules/${s.id}`, { enabled: false });

    const run = await call("POST", `/api/schedules/${s.id}/run`);
    assert.equal(run.status, 202);
    assert.deepEqual([run.json.added, run.json.job.status, run.json.job.prompt, run.json.job.scheduleId], [true, "queued", "Morning brief", s.id]);
    const listed = (await call("GET", `/api/bots/${bot.id}/schedules`)).json.schedules;
    assert.deepEqual(listed.map((x: any) => [x.id, x.enabled, x.nextRunAt, x.inLine]), [[s.id, false, s.nextRunAt, "queued"]]);

    const repeat = await call("POST", `/api/schedules/${s.id}/run`);
    assert.equal(repeat.status, 200);
    assert.deepEqual([repeat.json.added, repeat.json.job.id], [false, run.json.job.id]);

    const stranger = await call("POST", `/api/schedules/${bobs.id}/run`);
    assert.deepEqual([stranger.status, stranger.json.error], [404, "no such schedule"]);
    assert.equal(scheduler.list(BOB, bobBot.id)[0]!.inLine, null, "Bob's schedule did not run");

    await call("DELETE", `/api/schedules/${s.id}`);
    assert.equal((await call("POST", `/api/schedules/${s.id}/run`)).status, 404);
    assert.equal((await call("POST", `/api/schedules/00000000-0000-0000-0000-000000000000/run`)).status, 404);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    db.close();
  }
});

test("upgrading links each scheduled job still in line to its schedule, and leaves a prompt two schedules share unlinked", () => {
  // The database as it stood before jobs knew their schedule.
  const before = mkdtempSync(join(tmp, "migrations-"));
  cpSync(MIGRATIONS_DIR, before, { recursive: true, filter: (src) => !(src.endsWith(".sql") && basename(src) >= "0012") });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db, before);
  // The vault and bots modules read columns and tables this old schema lacks, so the provider and bot are written as the schema stood.
  const provider = { id: "claude-provider" };
  db.prepare("INSERT INTO providers (id, owner_id, name, kind) VALUES (?, ?, 'claude', 'claude_cli')").run(provider.id, LOCAL_OWNER);
  const bot = { id: "helper-bot" as BotId };
  db.prepare("INSERT INTO bots (id, owner_id, name, instructions, provider_id, model, workspace_path) VALUES (?, ?, 'Helper', '', ?, 'sonnet', ?)").run(bot.id, LOCAL_OWNER, provider.id, join(tmp, "workspaces", bot.id));
  const scheduler = createScheduler(db, createQueue(db), { get: (_owner, id) => (id === bot.id ? ({ id } as Bot) : undefined) }, { now });
  const brief = scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 9 * * *", prompt: "brief" });
  scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 9 * * *", prompt: "twice" });
  scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 17 * * *", prompt: "twice" });
  const add = (prompt: string, o: { status?: string; delegatedBy?: string; title?: string; createdAt?: string } = {}) => {
    const status = o.status ?? "queued";
    db.prepare("INSERT INTO jobs (owner_id, bot_id, prompt, status, delegated_by, title, created_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(LOCAL_OWNER, bot.id, prompt, status, o.delegatedBy ?? null, o.title ?? null, o.createdAt ?? "2999-01-01T00:00:00.000Z", status === "queued" ? null : "2026-06-01T09:00:00Z", status === "succeeded" ? "2026-06-01T09:01:00Z" : null);
  };
  add("brief", { status: "succeeded" });
  add("brief");
  add("twice");
  add("brief", { delegatedBy: "another-bot" });
  add("brief", { createdAt: "2000-01-01T00:00:00.000Z" }); // older than the schedule: a deleted one with the same prompt added it
  add("brief", { title: "Scheduled (*/5 * * * *): brief" }); // a schedule with another cron added it
  add("brief", { title: "Scheduled (0 9 * * *): brief" });

  migrate(db);
  const linked = db.prepare("SELECT prompt, status, delegated_by, schedule_id FROM jobs ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(linked, [
    { prompt: "brief", status: "succeeded", delegated_by: null, schedule_id: null },
    { prompt: "brief", status: "queued", delegated_by: null, schedule_id: brief.id },
    { prompt: "twice", status: "queued", delegated_by: null, schedule_id: null },
    { prompt: "brief", status: "queued", delegated_by: "another-bot", schedule_id: null },
    { prompt: "brief", status: "queued", delegated_by: null, schedule_id: null },
    { prompt: "brief", status: "queued", delegated_by: null, schedule_id: null },
    { prompt: "brief", status: "queued", delegated_by: null, schedule_id: brief.id },
  ]);
  assert.deepEqual([scheduler.runNow(LOCAL_OWNER, brief.id)!.added], [false], "run now sees the job that was already in line");
  db.close();
});

// ---------- all schedules

test("listAll returns every schedule of the owner across their bots, with the bot's name, and never another owner's", () => {
  const { vault, bots, scheduler, bot, provider } = boot();
  const second = bots.create(LOCAL_OWNER, { name: "Archivist", instructions: "", selection: { providerId: provider.id, model: "sonnet" }, tools: [] });
  const bobBot = bots.create(BOB, { name: "Bob's", instructions: "", selection: { providerId: vault.add(BOB, { name: "claude", kind: "claude_cli" }).id, model: "sonnet" }, tools: [] });
  scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 9 * * *", prompt: "helper one" });
  scheduler.create(LOCAL_OWNER, { botId: second.id, cron: "0 10 * * *", prompt: "archivist one" });
  scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 11 * * *", prompt: "helper two" });
  scheduler.create(BOB, { botId: bobBot.id, cron: "0 12 * * *", prompt: "Bob's prompt" });

  const mine = scheduler.listAll(LOCAL_OWNER);
  assert.deepEqual(mine.map((s) => s.botName), ["Archivist", "Helper", "Helper"], "grouped by bot name");
  assert.deepEqual(mine.map((s) => s.prompt).sort(), ["archivist one", "helper one", "helper two"]); // two made in one millisecond have no fixed order
  assert.deepEqual(scheduler.listAll(BOB).map((s) => [s.botName, s.prompt]), [["Bob's", "Bob's prompt"]]);
  assert.deepEqual(scheduler.listAll("nobody" as OwnerId), []);
});

test("listAll gives each schedule the end of its newest run that ran, and null before it has run", () => {
  const { queue, bots, scheduler, bot, provider } = boot();
  const quiet = bots.create(LOCAL_OWNER, { name: "Quiet", instructions: "", selection: { providerId: provider.id, model: "sonnet" }, tools: [] });
  const s = scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "* * * * *", prompt: "check" });
  scheduler.create(LOCAL_OWNER, { botId: quiet.id, cron: "* * * * *", prompt: "never ran" });
  const lastRun = () => scheduler.listAll(LOCAL_OWNER).find((x) => x.id === s.id)!.lastRun;
  const runOne = (outcome: Parameters<typeof queue.finish>[0]["outcome"]) => {
    const job = queue.claimNext({ ownerId: LOCAL_OWNER, botId: bot.id })!;
    return queue.finish({ ownerId: LOCAL_OWNER, id: job.id, outcome })!;
  };

  assert.equal(lastRun(), null);
  clock = at(6, 1, 9, 1);
  scheduler.tick();
  assert.equal(lastRun(), null, "a run still in line has not ended");

  const first = runOne({ status: "succeeded" });
  assert.deepEqual(lastRun(), { status: "succeeded", finishedAt: first.finishedAt, error: null });

  clock = at(6, 1, 9, 2);
  scheduler.tick();
  const second = runOne({ status: "failed", error: "the provider said no" });
  assert.deepEqual(lastRun(), { status: "failed", finishedAt: second.finishedAt, error: "the provider said no" });

  clock = at(6, 1, 9, 3);
  const queued = scheduler.tick()[0]!;
  queue.finish({ ownerId: LOCAL_OWNER, id: queued.id, outcome: { status: "cancelled" } });
  assert.equal(lastRun()?.status, "failed", "a job cancelled before it started never ran");
  assert.equal(scheduler.listAll(LOCAL_OWNER).find((x) => x.botName === "Quiet")!.lastRun, null);
});

test("GET /api/schedules lists only the owner's schedules, and another owner's can be neither paused nor deleted through the API", async () => {
  const { db, vault, bots, scheduler, bot } = boot();
  const bobBot = bots.create(BOB, { name: "Bob's", instructions: "", selection: { providerId: vault.add(BOB, { name: "claude", kind: "claude_cli" }).id, model: "sonnet" }, tools: [] });
  const bobs = scheduler.create(BOB, { botId: bobBot.id, cron: "* * * * *", prompt: "Bob's prompt" });
  const mine = scheduler.create(LOCAL_OWNER, { botId: bot.id, cron: "0 9 * * *", prompt: "Morning brief" });
  const unused = (): never => {
    throw new Error("not used by these tests");
  };
  const server: Server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    bots,
    chat: createChat(db, bots, { run: unused }),
    search: createSearch(db),
    settings: createSettingsApi({ vault, bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } }),
    schedules: createSchedulesApi({ scheduler }),
    approvals: createApprovalsApi({ db, bots, key: Buffer.alloc(32) }),
    usage: createUsageApi({ db, bots }),
    memories: createMemoriesApi({ memories: createMemories(db), bots }),
    aboutMe: createAboutMe(db),
    assets: {},
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };
  try {
    const listed = await call("GET", "/api/schedules");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
    assert.deepEqual(listed.json.schedules.map((s: any) => [s.id, s.botName, s.prompt, s.enabled, s.lastRun]), [[mine.id, "Helper", "Morning brief", true, null]]);

    const paused = await call("PATCH", `/api/schedules/${mine.id}`, { enabled: false });
    assert.equal(paused.status, 200);
    assert.equal((await call("GET", "/api/schedules")).json.schedules[0].enabled, false, "the list shows what the card just changed");

    assert.equal((await call("PATCH", `/api/schedules/${bobs.id}`, { enabled: false })).status, 404);
    assert.equal((await call("DELETE", `/api/schedules/${bobs.id}`)).status, 404);
    assert.equal(scheduler.get(BOB, bobs.id)!.enabled, true, "Bob's schedule is still on");

    assert.equal((await call("DELETE", `/api/schedules/${mine.id}`)).status, 200);
    assert.deepEqual((await call("GET", "/api/schedules")).json.schedules, []);
    assert.equal(scheduler.listAll(BOB).length, 1, "and still there");
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    db.close();
  }
});
