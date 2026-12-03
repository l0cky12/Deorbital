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
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import type { KillPoint } from "./fixtures/kill-at.ts";

// The whole app, started the way `npm start` starts it, killed at one step of a scheduled job's run, then
// started again. The job must still run once, post once, leave its bot free, and not re-ask for a stored reply.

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

const CASES: Record<KillPoint, Case> = {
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
};

let tmp: string;
let fake: Server;
let fakeUrl: string;
/** Every request the fake received, answered or not. */
let asked: number;
/** Requests the fake holds until the test releases them. */
let held: ServerResponse[];
let apps: ChildProcess[];

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-restart-"));
  asked = 0;
  held = [];
  apps = [];
  fake = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      asked++;
      held.push(res);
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
  for (const res of held.splice(0)) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: REPLY } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } }));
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

/** A bot on the fake OpenRouter, with a schedule for it that is already due. `now` is the clock the cron is built from. */
function seed(now = new Date()): Bot {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const provider = vault.add(LOCAL_OWNER, { name: "OpenRouter", kind: "openrouter", apiKey: "test-key" });
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const bot = bots.create(LOCAL_OWNER, { name: "Builder", instructions: "Be brief.", selection: { providerId: provider.id, model: "m" }, tools: [] });
  createScheduler(db, createQueue(db), bots).create(LOCAL_OWNER, { botId: bot.id, cron: farCron(now), prompt: PROMPT });
  db.exec("UPDATE schedules SET next_run_at = '2000-01-01T00:00:00.000Z'");
  db.close();
  return bot;
}

type Exit = { code: number | null; signal: NodeJS.Signals | null };
/** `exit` is undefined while the app runs, and its stderr is complete once it is set. */
type App = { exit: () => Exit | undefined; stderr: () => string };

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
    stdio: ["ignore", "ignore", "pipe"],
  });
  apps.push(app);
  let stderr = "";
  let exit: Exit | undefined;
  app.stderr!.on("data", (d) => (stderr += d));
  app.once("close", (code, signal) => (exit = { code, signal }));
  return { exit: () => exit, stderr: () => stderr };
}

async function until<T>(what: string, check: () => T | undefined, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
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

/** Wait for a job to end, answering every request the app makes meanwhile. */
function finished(id: number): Promise<string> {
  return until(`job ${id} to finish`, () => {
    release();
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
