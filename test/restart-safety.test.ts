import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createQueue } from "../src/queue/queue.ts";
import { nextRun, parseCron } from "../src/scheduler/cron.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { expireAllPending, setRule } from "../src/approvals/approvals.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import type { KillPoint } from "./fixtures/kill-at.ts";
import { baseSeed, withSeed, type Rng } from "./fixtures/seeded.ts";

// The whole app, started the way `npm start` starts it, killed at one step of a scheduled job's run, then
// started again. The job must still run once, post once, leave its bot free, and not re-ask for a stored reply.
// The same holds when the job waits on a tool approval, and across a random order of kill points and restarts.

const PROMPT = "Check the nightly build.";
const REPLY = "The nightly build passed.";
const KILL_AT = import.meta.resolve("./fixtures/kill-at.ts");

type Rows = {
  jobs: { id: number; status: string; conversation_id: string | null }[];
  chats: { id: string }[];
  messages: { conversation_id: string; role: string; content: string }[];
  usage: number;
};
/** The rows in short: job statuses, chats, whether each job has its chat, message roles, usage rows. */
type Summary = { jobs: string[]; chats: number; linked: boolean[]; messages: string[]; usage: number };

type Case = {
  /** What stderr says the preload killed the app at. */
  fired: RegExp;
  atCrash: Summary;
  /** Provider requests for the job before the crash, and after the restart. */
  asked: [before: number, after: number];
  why: string;
};

const running = (chats: number, messages: string[], usage: number): Summary => ({ jobs: ["running"], chats, linked: [chats === 1], messages, usage });

const JOB_POINTS = ["after-claim", "mid-link", "after-link", "after-user-message", "after-usage", "after-reply", "before-finish", "after-finish"] as const satisfies readonly KillPoint[];
const CASES: Record<(typeof JOB_POINTS)[number], Case> = {
  "after-claim": {
    fired: /^after UPDATE jobs SET status = 'running',/,
    atCrash: running(0, [], 0),
    asked: [0, 1],
    why: "it died before opening a chat, so the restart asks once",
  },
  "mid-link": {
    fired: /^after UPDATE jobs SET conversation_id/,
    atCrash: running(0, [], 0),
    asked: [0, 1],
    why: "the half-made chat rolled back, so the restart opens one chat and asks once",
  },
  "after-link": {
    fired: /^after UPDATE jobs SET conversation_id .* -> after COMMIT$/,
    atCrash: running(1, [], 0),
    asked: [0, 1],
    why: "the chat is linked but empty, so the restart posts the prompt there and asks once",
  },
  "after-user-message": {
    fired: /^after INSERT INTO messages .* \[user\] -> after COMMIT$/,
    atCrash: running(1, ["user"], 0),
    asked: [0, 1],
    why: "it died before asking, so the restart answers the posted prompt with one request",
  },
  "after-usage": {
    fired: /^after INSERT INTO usage/,
    atCrash: running(1, ["user"], 1),
    asked: [1, 1],
    why: "the answer arrived but was not stored, so the restart has to ask again",
  },
  "after-reply": {
    fired: /^after INSERT INTO messages .* \[assistant\] -> after COMMIT$/,
    atCrash: running(1, ["user", "assistant"], 1),
    asked: [1, 0],
    why: "the reply is stored, so the restart finishes the job without asking",
  },
  "before-finish": {
    fired: /^before UPDATE jobs SET status = \?,/,
    atCrash: running(1, ["user", "assistant"], 1),
    asked: [1, 0],
    why: "the reply is stored, so the restart finishes the job without asking",
  },
  "after-finish": {
    fired: /^after UPDATE jobs SET status = \?,/,
    atCrash: { ...running(1, ["user", "assistant"], 1), jobs: ["succeeded"] },
    asked: [1, 0],
    why: "the job had already finished, so the restart leaves it alone and asks nothing",
  },
};

let tmp: string;
let fake: Server;
let fakeUrl: string;
/** Every request the fake received, answered or not. */
let asked: number;
/** Requests the fake holds until the test releases them, with the answer each gets. */
let held: { res: ServerResponse; message: unknown }[];
/** Whether the fake answers a bot that has the files tool with a call to it. Set by `seed` for an approval scenario. */
let callTool: boolean;
let apps: ChildProcess[];

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-restart-"));
  asked = 0;
  held = [];
  callTool = false;
  apps = [];
  fake = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      asked++;
      const completion = JSON.parse(body) as { tools?: { function: { name: string } }[]; messages: { role: string }[] };
      // In an approval scenario the bot calls its files tool first, and answers once the result is back.
      const callsTool = callTool && completion.tools?.some((t) => t.function.name === "workspace_files") === true && !completion.messages.some((m) => m.role === "tool");
      const message = callsTool
        ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "workspace_files", arguments: '{"op":"list"}' } }] }
        : { role: "assistant", content: REPLY };
      held.push({ res, message });
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const app of apps) if (app.exitCode === null && app.signalCode === null) app.kill("SIGKILL");
  fake.closeAllConnections();
  await new Promise((resolve) => fake.close(resolve));
  rmSync(tmp, { recursive: true, force: true });
});

/** Answer every request the fake is holding. */
function release(): void {
  for (const { res, message } of held.splice(0)) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } }));
  }
}

const HOUR_MS = 3_600_000;

/**
 * A daily cron whose next match is about 12 hours after `now`, in the host's time zone. The seeded schedule is forced
 * due once, and after that run the scheduler would add a second job if the clock reached the cron's time again. A fixed
 * time like `0 8 * * *` does that to any run that crosses it, so the time is taken from the clock instead.
 */
function farCron(now: Date): string {
  return `${now.getMinutes()} ${(now.getHours() + 12) % 24} * * *`;
}

test("the seeded cron cannot come round during a run, whatever time the run starts", () => {
  const start = new Date(2026, 5, 15).getTime(); // a local midnight, no clock change that day in most zones
  for (let minute = 0; minute < 24 * 60; minute++) {
    for (const second of [0, 30, 59]) {
      const now = new Date(start + minute * 60_000 + second * 1000);
      const gap = nextRun(parseCron(farCron(now)), now).getTime() - now.getTime();
      assert.ok(gap >= 11 * HOUR_MS, `at ${now.toTimeString().slice(0, 8)} the next run is only ${Math.round(gap / 60_000)} minutes away`);
    }
  }
});

/**
 * A bot on the fake OpenRouter, with a schedule for it that is already due. `now` is the clock the cron is built from.
 * With `approval` the bot has a tool set to ask first, and the fake calls it once per run.
 */
function seed(now = new Date(), approval = false): Bot {
  callTool = approval;
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const provider = vault.add(LOCAL_OWNER, { name: "OpenRouter", kind: "openrouter", apiKey: "test-key" });
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const bot = bots.create(LOCAL_OWNER, { name: "Builder", instructions: "Be brief.", selection: { providerId: provider.id, model: "m" }, tools: approval ? ["workspace_files"] : [] });
  if (approval) setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "workspace_files", rule: "approval" });
  createScheduler(db, createQueue(db), bots).create(LOCAL_OWNER, { botId: bot.id, cron: farCron(now), prompt: PROMPT });
  db.exec("UPDATE schedules SET next_run_at = '2000-01-01T00:00:00.000Z'");
  db.close();
  return bot;
}

type Exit = { code: number | null; signal: NodeJS.Signals | null };
/** `exit` is undefined while the app runs, and its stderr is complete once it is set. `url` is undefined until it listens. */
type App = { exit: () => Exit | undefined; stderr: () => string; url: () => string | undefined; kill: () => void };

/** Start `src/main.ts`, with the kill-at preload when `killAt` is given. */
function launch(killAt?: KillPoint): App {
  const preload = killAt ? ["--import", KILL_AT] : [];
  const app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", ...preload, "src/main.ts"], {
    env: {
      ...process.env,
      DEORBITAL_DATA_DIR: tmp,
      HOST: "127.0.0.1",
      DEORBITAL_NO_SIGN_IN: "1", // sign-in has its own tests; these call the API directly
      PORT: "0",
      DEORBITAL_BACKUP_HOURS: "0",
      DEORBITAL_OPENROUTER_URL: fakeUrl,
      ...(killAt ? { KILL_AT: killAt } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  apps.push(app);
  let stderr = "";
  let stdout = "";
  let exit: Exit | undefined;
  app.stdout!.on("data", (d) => (stdout += d));
  app.stderr!.on("data", (d) => (stderr += d));
  app.once("close", (code, signal) => (exit = { code, signal }));
  return { exit: () => exit, stderr: () => stderr, url: () => /running at (http:\/\/\S+)/.exec(stdout)?.[1], kill: () => void app.kill("SIGKILL") };
}

async function until<T>(what: string, check: () => T | undefined | Promise<T | undefined>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Read the app's database from outside, as the owner's records stand now. A restarted app first recovers the WAL the
 * killed one left, and holds the WAL index for that, so a read meanwhile waits instead of failing with SQLITE_BUSY_RECOVERY.
 */
function read<T>(sql: string, ...params: SQLInputValue[]): T[] {
  const db = new DatabaseSync(join(tmp, "app.db"), { readOnly: true, timeout: 5000 });
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row }) as T);
  } finally {
    db.close();
  }
}

function rows(): Rows {
  return {
    jobs: read("SELECT id, status, conversation_id FROM jobs ORDER BY id"),
    chats: read("SELECT id FROM conversations ORDER BY rowid"),
    messages: read("SELECT conversation_id, role, content FROM messages ORDER BY id"),
    usage: read<{ n: number }>("SELECT count(*) AS n FROM usage")[0]!.n,
  };
}

const summary = (r: Rows): Summary => ({
  jobs: r.jobs.map((j) => j.status),
  chats: r.chats.length,
  linked: r.jobs.map((j) => j.conversation_id !== null && r.chats.some((c) => c.id === j.conversation_id)),
  messages: r.messages.map((m) => m.role),
  usage: r.usage,
});

const approvalRows = () => read<{ id: number; status: string }>("SELECT id, status FROM approvals ORDER BY id");
const toolRuns = () => read<{ n: number }>(`SELECT count(*) AS n FROM activity_log WHERE kind = 'action' AND detail LIKE '%"outcome":"ran"%'`)[0]!.n;

/** Approve every request the app is waiting on, as the owner would. An app that dies in the middle of the call is not an error. */
async function approvePending(app: App): Promise<void> {
  const base = app.url();
  if (base === undefined) return;
  for (const { id } of read<{ id: number }>("SELECT id FROM approvals WHERE status = 'pending'")) {
    await fetch(`${base}/api/approvals/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "approved" }) }).catch(() => {});
  }
}

/** Wait for a job to end, answering every request the app makes meanwhile, and approving what it waits on when given `app`. */
function finished(id: number, app?: App): Promise<string> {
  return until(`job ${id} to finish`, async () => {
    release();
    if (app) await approvePending(app);
    const status = read<{ status: string }>("SELECT status FROM jobs WHERE id = ?", id)[0]?.status;
    return status === "succeeded" || status === "failed" || status === "cancelled" ? status : undefined;
  });
}

test("reading the app's database from outside waits while another process holds its lock", async () => {
  const path = join(tmp, "app.db");
  openDb(path).close();
  // A restarted app holds the lock for a moment while it recovers the log the killed one left (#143).
  const holder = spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--input-type=module",
      "-e",
      `import { DatabaseSync } from "node:sqlite";
       const db = new DatabaseSync(process.argv[1]);
       db.exec("PRAGMA locking_mode = EXCLUSIVE");
       db.prepare("SELECT count(*) FROM sqlite_master").get();
       process.stdout.write("locked\\n");
       setTimeout(() => db.close(), 300);`,
      path,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  apps.push(holder);
  await new Promise((resolve) => holder.stdout!.once("data", resolve));
  assert.deepEqual(read("SELECT count(*) AS n FROM jobs"), [{ n: 0 }]);
});

for (const [point, c] of Object.entries(CASES) as [KillPoint, Case][]) {
  test(`a scheduled job killed ${point} runs once after a restart and leaves its bot free`, async (t) => {
    const bot = seed();

    const doomed = launch(point);
    if (c.asked[0] > 0) {
      await until("the run to reach the provider", () => (held.length > 0 ? true : undefined));
      release();
    }
    const exit = await until(`the app to be killed ${point}`, doomed.exit);
    assert.deepEqual(exit, { code: null, signal: "SIGKILL" }, doomed.stderr());
    const fired = doomed.stderr().match(new RegExp(`^kill-at ${point}: (.*)$`, "m"))?.[1];
    assert.match(fired ?? "(the kill point never fired)", c.fired);
    const crash = rows();
    const askedAtCrash = asked;
    assert.deepEqual(summary(crash), c.atCrash, "the rows at the crash show the kill came at the intended step");
    assert.equal(askedAtCrash, c.asked[0]);

    launch();
    const [{ id }] = crash.jobs as [Rows["jobs"][number]];
    assert.equal(await finished(id), "succeeded");
    const after = rows();
    const askedAfter = asked - askedAtCrash;
    t.diagnostic(JSON.stringify({ point, fired, atCrash: summary(crash), afterRestart: summary(after), asked: [askedAtCrash, askedAfter], why: c.why }));

    // (a) The job ran once, in one chat, and the schedule did not add another job.
    assert.equal(after.chats.length, 1);
    const [chat] = after.chats as [{ id: string }];
    assert.deepEqual(after.jobs, [{ id, status: "succeeded", conversation_id: chat.id }]);
    // (b) Nothing was posted twice.
    assert.deepEqual(after.messages, [
      { conversation_id: chat.id, role: "user", content: PROMPT },
      { conversation_id: chat.id, role: "assistant", content: REPLY },
    ]);
    // (d) The provider was asked again only when no reply had been stored.
    assert.equal(askedAfter, c.asked[1], c.why);

    // (c) The bot is free: nothing is left active, and its next job runs.
    assert.deepEqual(read("SELECT id FROM jobs WHERE bot_id = ? AND status IN ('running', 'awaiting_approval')", bot.id), []);
    const db = new DatabaseSync(join(tmp, "app.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    const second = createQueue(db).enqueue({ ownerId: LOCAL_OWNER, botId: bot.id, prompt: "Check the release notes.", source: "schedule" });
    db.close();
    assert.equal(await finished(second.id), "succeeded");
    assert.deepEqual(read("SELECT id FROM jobs WHERE bot_id = ? AND status IN ('running', 'awaiting_approval')", bot.id), []);
  });
}

type Ledger = { approvals: string[]; ran: number };
const ledger = (): Ledger => ({ approvals: approvalRows().map((a) => a.status), ran: toolRuns() });

type ApprovalCase = { fired: RegExp; atCrash: Ledger; asked: [before: number, after: number]; after: Ledger; why: string };

const APPROVAL_CASES = {
  "after-approval-asked": {
    fired: /^after INSERT INTO approvals/,
    atCrash: { approvals: ["pending"], ran: 0 },
    asked: [1, 2],
    after: { approvals: ["timed_out", "approved"], ran: 1 },
    why: "the request died with the run that made it, so the restart asks the model again and the owner answers a new request",
  },
  "after-approval-answered": {
    fired: /^after UPDATE approvals SET status = \?, decided_at = \?/,
    atCrash: { approvals: ["approved"], ran: 0 },
    asked: [1, 2],
    after: { approvals: ["approved", "approved"], ran: 1 },
    why: "the answer was stored but the tool had not run, so the restart asks again and the new request is the one that runs it",
  },
  "after-tool-ran": {
    fired: /^after INSERT INTO activity_log/,
    atCrash: { approvals: ["approved"], ran: 1 },
    asked: [1, 2],
    after: { approvals: ["approved", "approved"], ran: 2 },
    why: "the tool ran but the reply was not stored, so the restart asks the model again and each of the two approvals runs the tool once",
  },
} satisfies Record<string, ApprovalCase>;
const APPROVAL_POINTS = Object.keys(APPROVAL_CASES) as (keyof typeof APPROVAL_CASES)[];

/** What must hold once a job has been restarted into the end, however it was cut off on the way. */
function assertOneCleanRun(bot: Bot, approval: boolean): { id: number } {
  const after = rows();
  assert.equal(after.jobs.length, 1, "one job: the schedule did not add another");
  const [job] = after.jobs as [Rows["jobs"][number]];
  assert.equal(job.status, "succeeded");
  assert.equal(after.chats.length, 1);
  assert.deepEqual(after.messages.map((m) => [m.conversation_id, m.role, m.content]), [[job.conversation_id, "user", PROMPT], [job.conversation_id, "assistant", REPLY]], "the prompt and the reply are each stored once");
  assert.deepEqual(read("SELECT id FROM jobs WHERE bot_id = ? AND status IN ('running', 'awaiting_approval')", bot.id), [], "the bot is free");
  const { approvals, ran } = ledger();
  assert.ok(approvals.every((s) => s !== "pending"), `an approval is still pending: ${approvals}`);
  const approved = approvals.filter((s) => s === "approved").length;
  assert.ok(ran <= approved, `the tool ran ${ran} times for ${approved} approved requests`);
  assert.equal(ran >= 1, approval, approval ? "the tool never ran" : "a bot with no tool ran one");
  return job;
}

for (const point of APPROVAL_POINTS) {
  const c: ApprovalCase = APPROVAL_CASES[point];
  test(`a scheduled job killed ${point} while its tool waits for approval runs once after a restart`, async (t) => {
    const bot = seed(new Date(), true);

    const doomed = launch(point);
    const exit = await until(`the app to be killed ${point}`, async () => {
      release();
      await approvePending(doomed);
      return doomed.exit();
    });
    assert.deepEqual(exit, { code: null, signal: "SIGKILL" }, doomed.stderr());
    const fired = doomed.stderr().match(new RegExp(`^kill-at ${point}: (.*)$`, "m"))?.[1];
    assert.match(fired ?? "(the kill point never fired)", c.fired);
    assert.deepEqual(ledger(), c.atCrash, "the rows at the crash show the kill came at the intended step");
    const askedAtCrash = asked;
    assert.equal(askedAtCrash, c.asked[0]);

    const app = launch();
    const [{ id }] = rows().jobs as [Rows["jobs"][number]];
    assert.equal(await finished(id, app), "succeeded");
    t.diagnostic(JSON.stringify({ point, fired, atCrash: c.atCrash, afterRestart: ledger(), asked: [askedAtCrash, asked - askedAtCrash], why: c.why }));

    assertOneCleanRun(bot, true);
    assert.deepEqual(ledger(), c.after, c.why);
    assert.equal(asked - askedAtCrash, c.asked[1], c.why);
  });
}

const STARTUP_POINTS = ["after-expire-pending", "after-recover"] as const satisfies readonly KillPoint[];
const SEQUENCES = 6;

// A random order of kill points and a random number of restarts. A point that does not come up in a run (the job is past it)
// just lets the job finish, which is a restart too. The seed picks the order, the scenario and the count.
for (let n = 0; n < SEQUENCES; n++) {
  test(`a job cut off at a random series of points, with and without a waiting approval, still runs once (case ${n})`, (t) =>
    withSeed(baseSeed() + n, async (r: Rng, seedValue) => {
      const approval = n % 2 === 1;
      const pool: KillPoint[] = [...JOB_POINTS, ...STARTUP_POINTS, ...(approval ? APPROVAL_POINTS : [])];
      const points = Array.from({ length: r.between(2, 3) }, () => r.pick(pool));
      const bot = seed(new Date(), approval);
      const perRun = approval ? 2 : 1;
      let before = ledger();
      let ended = false;
      const log: string[] = [];
      t.after(() => t.diagnostic(JSON.stringify({ seed: seedValue, approval, points, launches: log })));

      for (const [i, point] of points.entries()) {
        const hadReply = rows().messages.some((m) => m.role === "assistant");
        const askedBefore = asked;
        const app = launch(point);
        const how = await until(`launch ${i} (${points}) to be killed or to finish the job`, async () => {
          release();
          if (approval) await approvePending(app);
          if (app.exit()) return "killed" as const;
          // One read: `every` is true of no jobs at all, and the schedule may add its job between two reads.
          const jobs = read<{ status: string }>("SELECT status FROM jobs");
          return jobs.length === 1 && jobs[0]!.status === "succeeded" ? ("finished" as const) : undefined;
        });
        log.push(`${point}: ${how}`);
        if (how === "finished") {
          app.kill();
          ended = true;
        } else {
          assert.deepEqual(app.exit(), { code: null, signal: "SIGKILL" }, app.stderr());
        }
        assert.ok(asked - askedBefore <= perRun, `launch ${i} asked the provider ${asked - askedBefore} times`);
        if (hadReply) assert.equal(asked - askedBefore, 0, `launch ${i} asked again though the reply was stored`);

        const now = rows();
        assert.ok(now.jobs.length <= 1, "one job per bot");
        assert.ok(now.jobs.filter((j) => j.status === "running").length <= 1);
        const after = ledger();
        assert.ok(after.ran >= before.ran, "an activity row was lost");
        for (const [k, was] of before.approvals.entries()) {
          const expected = was === "pending" ? "timed_out" : was;
          assert.equal(after.approvals[k], expected, `approval ${k + 1} was ${was} and is now ${after.approvals[k]}`);
        }
        before = after;
        if (ended) break;
      }

      if (!ended) {
        const app = launch();
        const [job] = rows().jobs;
        const id = job?.id ?? (await until("the schedule to add its job", () => rows().jobs[0]?.id));
        const hadReply = rows().messages.some((m) => m.role === "assistant");
        const askedBefore = asked;
        assert.equal(await finished(id, app), "succeeded");
        if (hadReply) assert.equal(asked - askedBefore, 0, "the last run asked again though the reply was stored");
        assert.ok(asked - askedBefore <= perRun);
      }
      assertOneCleanRun(bot, approval);
    }));
}

const QUEUE_OPS = new URL("./fixtures/queue-ops-child.ts", import.meta.url).pathname;
const QUEUE_POINTS = ["after-await-approval", "after-resume", "after-approval-asked", "after-approval-answered", "after-finish", "after-cancel"] as const satisfies readonly KillPoint[];

// The queue's own transitions, which the app reaches only some of today (it never parks a job as awaiting_approval, and
// cancels only when a reply is stopped): a process running random queue and approval operations is killed at each one.
for (const [n, point] of QUEUE_POINTS.entries()) {
  test(`a process killed ${point} in the middle of random queue and approval operations leaves a queue the next start recovers`, () =>
    withSeed(baseSeed() + n, async (_r, seedValue) => {
      const path = join(tmp, `ops-${n}.db`);
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", KILL_AT, QUEUE_OPS, path, String(seedValue)], {
        env: { ...process.env, KILL_AT: point },
        stdio: ["ignore", "ignore", "pipe"],
      });
      apps.push(child);
      let stderr = "";
      child.stderr!.on("data", (d) => (stderr += d));
      const exit = await new Promise<Exit>((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
      assert.deepEqual(exit, { code: null, signal: "SIGKILL" }, `the kill point ${point} never came up in this script: ${stderr}`);

      const db = openDb(path);
      try {
        const snapshot = () => ({
          jobs: db.prepare("SELECT id, bot_id, status, error FROM jobs ORDER BY id").all().map((j) => ({ ...j })) as { id: number; bot_id: string; status: string; error: string | null }[],
          approvals: db.prepare("SELECT id, status FROM approvals ORDER BY id").all().map((a) => ({ ...a })) as { id: number; status: string }[],
        });
        const crashed = snapshot();
        const finishes = new Map<number, number>();
        const queue = createQueue(db, { onFinish: (job) => finishes.set(job.id, (finishes.get(job.id) ?? 0) + 1) });

        expireAllPending(db);
        queue.failDelegated("interrupted by restart");
        queue.recover();
        const started = snapshot();
        assert.deepEqual(started.jobs.filter((j) => j.status === "running" || j.status === "awaiting_approval"), [], "nothing is left running");
        assert.deepEqual(started.approvals.filter((a) => a.status === "pending"), [], "no request is left pending");
        assert.deepEqual(
          started.jobs.map((j) => [j.id, j.status]),
          crashed.jobs.map((j) => [j.id, j.status === "running" || j.status === "awaiting_approval" ? "queued" : j.status]),
          "recover requeues the cut-off jobs and touches no other",
        );
        assert.deepEqual(
          started.approvals,
          crashed.approvals.map((a) => ({ id: a.id, status: a.status === "pending" ? "timed_out" : a.status })),
          "a decided request is never changed, and a pending one times out",
        );

        for (const bot of new Set(started.jobs.map((j) => j.bot_id))) {
          for (let job = queue.claimNext({ ownerId: LOCAL_OWNER, botId: bot }); job; job = queue.claimNext({ ownerId: LOCAL_OWNER, botId: bot })) {
            assert.ok(queue.finish({ ownerId: LOCAL_OWNER, id: job.id, outcome: { status: "succeeded" } }));
          }
        }
        const drained = snapshot();
        assert.ok(drained.jobs.every((j) => ["succeeded", "failed", "cancelled"].includes(j.status)), "every job ends");
        for (const j of drained.jobs) {
          assert.equal(j.status === "failed", j.error !== null);
          const was = crashed.jobs.find((c) => c.id === j.id)!;
          if (["succeeded", "failed", "cancelled"].includes(was.status)) assert.equal(j.status, was.status, `job ${j.id} left its terminal status`);
        }
        assert.ok([...finishes.values()].every((n) => n === 1), "no job finished twice");
      } finally {
        db.close();
      }
    }));
}
