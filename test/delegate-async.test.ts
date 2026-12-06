import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listPending, resolveApproval } from "../src/approvals/approvals.ts";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { createChat, WAITING_FOR_JOB, type ConversationId } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createHandoffs, type HandoffLimits } from "../src/handoff/handoff.ts";
import { createMemories } from "../src/memory/memory.ts";
import type { Providers } from "../src/providers/providers.ts";
import type { RunRequest, RunResult } from "../src/providers/types.ts";
import { createQueue } from "../src/queue/queue.ts";
import { startWorker } from "../src/queue/worker.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSearch } from "../src/search/search.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

let tmp: string;
const stops: (() => void)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-async-"));
});
afterEach(() => {
  while (stops.length) stops.pop()!();
  rmSync(tmp, { recursive: true, force: true });
});

type Req = Omit<RunRequest, "model">;
type Handler = (req: Req) => RunResult | Promise<RunResult>;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, check: () => boolean): Promise<void> => {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await wait(5);
  }
};
/** Which of the markers the prompt names last: a prompt holds the whole chat, so the newest message is the last one named. */
const latest = (prompt: string, markers: string[]): string => markers.reduce((a, b) => (prompt.lastIndexOf(b) > prompt.lastIndexOf(a) ? b : a));
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
};
/** A run that never answers until it is stopped, then fails the way an aborted request does. */
const untilStopped = (req: Req): Promise<RunResult> =>
  new Promise((_resolve, reject) => {
    if (req.signal!.aborted) reject(req.signal!.reason);
    else req.signal!.addEventListener("abort", () => reject(req.signal!.reason), { once: true });
  });

/** Boss (the lead) and two helpers on a scripted provider. A handler per model answers each run; the default answers "done". */
function setup(limits: Partial<HandoffLimits> = {}, waitMs?: number) {
  const dir = mkdtempSync(join(tmp, "case-"));
  const db = openDb(join(dir, "app.db"));
  stops.push(() => db.close());
  const vault = createVault(db, loadMasterKey(join(dir, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(dir, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const make = (name: string) => bots.create(LOCAL_OWNER, { name, instructions: `You are ${name}.`, selection: { providerId: provider.id, model: name.toLowerCase() }, tools: name === "Boss" ? ["delegate"] : [] });
  const boss = make("Boss");
  const scout = make("Scout");
  const writer = make("Writer");

  const handlers = new Map<string, Handler>();
  const runs: { model: string; req: Req }[] = [];
  let inFlight = 0;
  let mostAtOnce = 0;
  const providers: Pick<Providers, "run"> = {
    async run(_owner, selection, req) {
      runs.push({ model: selection.model, req });
      inFlight++;
      mostAtOnce = Math.max(mostAtOnce, inFlight);
      try {
        return await (handlers.get(selection.model) ?? (() => ({ text: "done" })))(req);
      } finally {
        inFlight--;
      }
    },
  };
  const queue = createQueue(db);
  const make4 = () =>
    createHandoffs(db, {
      queue,
      bots,
      vault,
      providers,
      pollMs: 5,
      waitMs,
      toolsFor: (o, b, signal, delegation) => toolbox.forBot(o, b, signal, { source: "handoff", delegation }),
      limits,
    });
  const handoffs = make4();
  const toolbox = createToolbox(db, { handoffs, approvalPollMs: 5 });
  const chat = createChat(db, bots, providers, toolbox);

  /** The lead's tools for one turn. Everything started from one set shares one spending cap. */
  const turn = (who: Bot = boss, conversationId?: string) => toolbox.forBot(LOCAL_OWNER, who, undefined, { source: "chat", conversationId })!;
  const call = async (set: ReturnType<typeof turn>, name: string, args: unknown) => JSON.parse(await set.call(name, args)) as Record<string, unknown> & { ok: boolean; reason?: string };
  const ended = async (jobId: number) => {
    await until(`job ${jobId} to end`, () => ["succeeded", "failed", "cancelled"].includes(queue.get(LOCAL_OWNER, jobId)!.status));
    return queue.get(LOCAL_OWNER, jobId)!;
  };
  /** A helper's own tool calls wait for a person, so a test that has helpers hand work on approves them. */
  const approver = () => {
    const timer = setInterval(() => {
      for (const a of listPending(db, { ownerId: LOCAL_OWNER })) resolveApproval(db, { ownerId: LOCAL_OWNER, id: a.id, decision: "approved" });
    }, 5);
    stops.push(() => clearInterval(timer));
  };
  const queuedFor = (bot: Bot) => queue.list(LOCAL_OWNER, bot.id).filter((j) => j.source === "wake");
  return { db, bots, boss, scout, writer, handlers, runs, queue, handoffs, make4, toolbox, chat, turn, call, ended, approver, queuedFor, mostAtOnce: () => mostAtOnce, providers, vault };
}

test("delegate returns a job id before the helper finishes, and the result is read later", async () => {
  const s = setup();
  const release = gate();
  s.handlers.set("scout", async () => (await release.opened, { text: "three sources" }));

  const lead = s.turn();
  const started = await s.call(lead, "delegate", { bot: "Scout", task: "Find sources." });

  assert.equal(started.ok, true);
  assert.equal(typeof started.jobId, "number");
  await until("the helper to start", () => s.runs.length === 1);
  const mid = await s.call(lead, "job_status", { jobId: started.jobId });
  assert.deepEqual([mid.ok, mid.state, mid.result], [true, "running", undefined], "the helper has not finished, and the call already returned");

  release.open();
  await s.ended(started.jobId as number);
  const done = await s.call(lead, "job_status", { jobId: started.jobId });
  assert.deepEqual([done.state, done.result, done.helper], ["succeeded", "three sources", "Scout"]);
});

test("two helpers run at the same time", async () => {
  const s = setup();
  const release = gate();
  s.handlers.set("scout", async () => (await release.opened, { text: "scout done" }));
  s.handlers.set("writer", async () => (await release.opened, { text: "writer done" }));

  const lead = s.turn();
  const a = await s.call(lead, "delegate", { bot: "Scout", task: "a" });
  const b = await s.call(lead, "delegate", { bot: "Writer", task: "b" });
  await until("both helpers to be running", () => s.mostAtOnce() === 2);
  assert.deepEqual([a.ok, b.ok], [true, true]);
  assert.notEqual(a.jobId, b.jobId);

  release.open();
  assert.equal((await s.ended(a.jobId as number)).summary, "scout done");
  assert.equal((await s.ended(b.jobId as number)).summary, "writer done");
});

test("a helper may hand a part on, one level deeper, and the next level is refused at the depth cap", async () => {
  const s = setup();
  s.approver();
  const seen: { writer?: Record<string, unknown> } = {};
  s.handlers.set("scout", async (req) => {
    const sub = JSON.parse(await req.tools!.call("delegate", { bot: "Writer", task: "part two" })) as { ok: boolean; jobId: number };
    assert.equal(sub.ok, true, "depth 2 is allowed");
    const read = JSON.parse(await req.tools!.call("job_status", { jobId: sub.jobId, waitSeconds: 5 })) as { result: string };
    return { text: `scout used: ${read.result}` };
  });
  s.handlers.set("writer", async (req) => {
    seen.writer = JSON.parse(await req.tools!.call("delegate", { bot: "Scout", task: "part three" })) as Record<string, unknown>;
    return { text: "writer done" };
  });

  const lead = s.turn();
  const started = await s.call(lead, "delegate", { bot: "Scout", task: "whole job" });
  const job = await s.ended(started.jobId as number);

  assert.equal(job.summary, "scout used: writer done", "the helper read its own helper's result");
  assert.equal(seen.writer!.ok, false);
  assert.equal(seen.writer!.reason, "too_deep");
  assert.match(String(seen.writer!.message), /2 levels/);
  assert.deepEqual(s.db.prepare("SELECT depth FROM delegations ORDER BY job_id").all().map((r) => r.depth), [1, 2], "no third job exists");
});

test("a lower depth cap refuses the first hand-on", async () => {
  const s = setup({ maxDepth: 1 });
  s.approver();
  let refused: Record<string, unknown> | undefined;
  s.handlers.set("scout", async (req) => {
    refused = JSON.parse(await req.tools!.call("delegate", { bot: "Writer", task: "x" })) as Record<string, unknown>;
    return { text: "ok" };
  });
  const started = await s.call(s.turn(), "delegate", { bot: "Scout", task: "x" });
  await s.ended(started.jobId as number);
  assert.equal(refused!.reason, "too_deep");
});

test("a lead may have only so many jobs unfinished, and a finished one frees a place", async () => {
  const s = setup({ maxParallel: 2 });
  const release = gate();
  s.handlers.set("scout", async () => (await release.opened, { text: "a" }));
  s.handlers.set("writer", async () => (await release.opened, { text: "b" }));
  const lead = s.turn();

  const first = await s.call(lead, "delegate", { bot: "Scout", task: "1" });
  const second = await s.call(lead, "delegate", { bot: "Writer", task: "2" });
  const third = await s.call(lead, "delegate", { bot: "Scout", task: "3" });
  assert.deepEqual([first.ok, second.ok, third.ok, third.reason], [true, true, false, "too_many"]);
  assert.equal(s.queue.list(LOCAL_OWNER, s.scout.id).length, 1, "the refused task never became a job");

  release.open();
  await s.ended(first.jobId as number);
  await s.ended(second.jobId as number);
  assert.equal((await s.call(lead, "delegate", { bot: "Scout", task: "4" })).ok, true);
});

test("the spending cap stops every running job of the lead's turn, refuses more, and a new turn starts fresh", async () => {
  const s = setup({ budgetUsd: 0.05 });
  s.handlers.set("scout", async (req) => {
    req.onUsage!({ inputTokens: 10, outputTokens: 10, costUsd: 0.06 });
    return untilStopped(req);
  });
  s.handlers.set("writer", untilStopped);

  const lead = s.turn();
  const b = await s.call(lead, "delegate", { bot: "Writer", task: "waits" });
  const a = await s.call(lead, "delegate", { bot: "Scout", task: "spends" });
  const stoppedA = await s.ended(a.jobId as number);
  const stoppedB = await s.ended(b.jobId as number);

  assert.deepEqual([stoppedA.status, stoppedA.error], ["failed", "the spending limit for these helpers was reached"]);
  assert.deepEqual([stoppedB.status, stoppedB.error], ["failed", "the spending limit for these helpers was reached"], "the other helper in the chain stops too");
  const more = await s.call(lead, "delegate", { bot: "Scout", task: "more" });
  assert.deepEqual([more.ok, more.reason], [false, "over_budget"]);

  s.handlers.set("scout", () => ({ text: "fresh" }));
  const next = await s.call(s.turn(), "delegate", { bot: "Scout", task: "new turn" });
  assert.equal(next.ok, true);
  assert.equal((await s.ended(next.jobId as number)).summary, "fresh");
});

test("the cap counts tokens when the provider reports no cost, and counts a run that reports only when it ends", async () => {
  const s = setup({ budgetTokens: 100 });
  s.handlers.set("scout", async (req) => {
    req.onUsage!({ inputTokens: 80, outputTokens: 40, costUsd: null });
    return untilStopped(req);
  });
  const lead = s.turn();
  const a = await s.call(lead, "delegate", { bot: "Scout", task: "x" });
  assert.match((await s.ended(a.jobId as number)).error!, /spending limit/);

  const s2 = setup({ budgetUsd: 0.05 });
  s2.handlers.set("scout", () => ({ text: "expensive", usage: { inputTokens: null, outputTokens: null, costUsd: 0.06 } }));
  const lead2 = s2.turn();
  const b = await s2.call(lead2, "delegate", { bot: "Scout", task: "x" });
  assert.equal((await s2.ended(b.jobId as number)).status, "succeeded", "a finished answer is kept");
  assert.equal((await s2.call(lead2, "delegate", { bot: "Writer", task: "y" })).reason, "over_budget");
});

test("job_cancel stops a running job and the jobs it handed on, tells nobody, and leaves finished jobs alone", async () => {
  const s = setup();
  const conversation = s.chat.start(LOCAL_OWNER, s.boss.id).id;
  s.approver();
  let subJob = 0;
  s.handlers.set("scout", async (req) => {
    subJob = (JSON.parse(await req.tools!.call("delegate", { bot: "Writer", task: "part" })) as { jobId: number }).jobId;
    return untilStopped(req);
  });
  s.handlers.set("writer", untilStopped);

  const lead = s.turn(s.boss, conversation);
  const started = await s.call(lead, "delegate", { bot: "Scout", task: "long" });
  await until("the sub-helper to run", () => s.runs.some((r) => r.model === "writer"));

  const cancelled = await s.call(lead, "job_cancel", { jobId: started.jobId });
  assert.deepEqual([cancelled.ok, cancelled.state], [true, "cancelled"]);
  assert.equal((await s.ended(subJob)).status, "cancelled", "the job it handed on is stopped too");
  assert.equal(s.runs.find((r) => r.model === "scout")!.req.signal!.aborted, true);
  assert.deepEqual(s.queuedFor(s.boss), [], "the lead asked for it, so it is not sent a message about it");

  const again = await s.call(lead, "job_cancel", { jobId: started.jobId });
  assert.deepEqual([again.ok, again.reason], [false, "finished"]);
});

test("job_cancel does not wait forever on a run that ignores the stop, so two bots cancelling each other cannot hang", async () => {
  const s = setup();
  s.handlers.set("scout", () => new Promise<RunResult>(() => {}));
  const started = await s.call(s.turn(), "delegate", { bot: "Scout", task: "stuck" });
  await until("the helper to run", () => s.runs.length === 1);

  const caller = new AbortController();
  setTimeout(() => caller.abort(), 40);
  const report = await s.handoffs.cancel(LOCAL_OWNER, s.boss, started.jobId as number, caller.signal);
  assert.equal(report.state, "running", "it came back while the run was still winding down");
});

test("a job that was cancelled stays cancelled when a sibling then hits the spending cap", async () => {
  const s = setup({ budgetUsd: 0.05 });
  s.handlers.set("scout", untilStopped);
  s.handlers.set("writer", async (req) => {
    await wait(60);
    req.onUsage!({ inputTokens: 1, outputTokens: 1, costUsd: 0.06 });
    return untilStopped(req);
  });
  const lead = s.turn();
  const a = await s.call(lead, "delegate", { bot: "Scout", task: "to cancel" });
  const b = await s.call(lead, "delegate", { bot: "Writer", task: "spends" });
  await s.call(lead, "job_cancel", { jobId: a.jobId });
  assert.equal((await s.ended(a.jobId as number)).status, "cancelled");
  assert.match((await s.ended(b.jobId as number)).error!, /spending limit/);
  assert.equal(s.queue.get(LOCAL_OWNER, a.jobId as number)!.status, "cancelled");
});

test("a dollar cap is reached exactly even when the sums are not exact in floating point", async () => {
  const s = setup({ budgetUsd: 0.1 });
  s.handlers.set("scout", async (req) => {
    req.onUsage!({ inputTokens: 1, outputTokens: 1, costUsd: 0.01 });
    req.onUsage!({ inputTokens: 1, outputTokens: 1, costUsd: 0.09 });
    return untilStopped(req);
  });
  const started = await s.call(s.turn(), "delegate", { bot: "Scout", task: "x" });
  assert.match((await s.ended(started.jobId as number)).error!, /spending limit/);
});

test("a bot reads and cancels only the jobs it handed over", async () => {
  const s = setup();
  const release = gate();
  s.handlers.set("scout", async () => (await release.opened, { text: "x" }));
  const started = await s.call(s.turn(), "delegate", { bot: "Scout", task: "mine" });

  const other = s.turn(s.writer);
  assert.equal((await s.call(other, "job_status", { jobId: started.jobId })).reason, "not_found");
  assert.equal((await s.call(other, "job_cancel", { jobId: started.jobId })).reason, "not_found");
  assert.equal((await s.call(s.turn(), "job_status", { jobId: 9999 })).reason, "not_found");
  assert.equal((await s.call(s.turn(), "job_status", { jobId: "1" })).reason, "invalid_input");
  release.open();
  await s.ended(started.jobId as number);
});

test("a restart fails every unfinished handed-over job as interrupted and tells the lead's chat, once", async () => {
  const s = setup({}, 100);
  const conversation = s.chat.start(LOCAL_OWNER, s.boss.id).id;
  const release = gate();
  s.handlers.set("scout", async () => (await release.opened, { text: "too late" }));
  const lead = s.turn(s.boss, conversation);
  const running = await s.call(lead, "delegate", { bot: "Scout", task: "running when it dies" });
  const waiting = await s.call(lead, "delegate", { bot: "Scout", task: "waiting when it dies" });
  await until("the first to run", () => s.runs.length === 1);

  const afterRestart = s.make4(); // a new process has no live helper runs
  assert.equal(afterRestart.interrupted(), 2);
  for (const id of [running.jobId, waiting.jobId] as number[]) {
    const job = s.queue.get(LOCAL_OWNER, id)!;
    assert.deepEqual([job.status, job.error], ["failed", "interrupted by restart"]);
  }
  assert.equal(afterRestart.interrupted(), 0, "a second call changes nothing");
  const notes = s.queuedFor(s.boss);
  assert.equal(notes.length, 2);
  assert.match(notes[0]!.prompt, /could not finish/);
  assert.match(notes[0]!.prompt, /interrupted by restart/);
  assert.equal(notes[0]!.conversationId, conversation);

  const report = await s.call(lead, "job_status", { jobId: running.jobId });
  assert.deepEqual([report.state, report.error], ["failed", "interrupted by restart"]);

  release.open(); // the old process's runs end by themselves, and cannot change a job that already failed
  await wait(250);
  assert.deepEqual(s.queue.list(LOCAL_OWNER, s.scout.id).map((j) => [j.status, j.error]), [["failed", "interrupted by restart"], ["failed", "interrupted by restart"]]);
});

test("a lead delegates two tasks, keeps replying, and then uses both results", async () => {
  const s = setup();
  const conversation = s.chat.start(LOCAL_OWNER, s.boss.id).id;
  const releaseScout = gate();
  const releaseWriter = gate();
  s.handlers.set("scout", async () => (await releaseScout.opened, { text: "SCOUT-RESULT: the tide table" }));
  s.handlers.set("writer", async () => (await releaseWriter.opened, { text: "WRITER-RESULT: the draft" }));
  s.handlers.set("boss", async (req) => {
    const now = latest(req.prompt, ["Please start both", "How is it going?", "Job "]);
    if (now === "Please start both") {
      await req.tools!.call("delegate", { bot: "Scout", task: "Find the tide table." });
      await req.tools!.call("delegate", { bot: "Writer", task: "Draft the note." });
      return { text: "Started both." };
    }
    if (now === "Job ") return { text: req.prompt.includes("WRITER-RESULT") && req.prompt.includes("SCOUT-RESULT") ? "Both are back, so here is the note." : "One is back." };
    return { text: "Still working." };
  });
  stops.push(startWorker({ db: s.db, queue: s.queue, chat: s.chat }, 10));

  assert.equal((await s.chat.send(LOCAL_OWNER, conversation, "Please start both.")).assistant.content, "Started both.");
  assert.equal((await s.chat.send(LOCAL_OWNER, conversation, "How is it going?")).assistant.content, "Still working.", "the lead keeps replying while the helpers run");

  releaseScout.open();
  releaseWriter.open();
  const id = conversation as ConversationId;
  await until("both results to reach the lead", () => s.chat.messages(LOCAL_OWNER, id).filter((m) => m.role === "assistant").length === 4);

  const messages = s.chat.messages(LOCAL_OWNER, id);
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user", "assistant", "user", "assistant", "user", "assistant"]);
  assert.match(messages[4]!.content, /SCOUT-RESULT|WRITER-RESULT/);
  assert.match(messages[6]!.content, /SCOUT-RESULT|WRITER-RESULT/);
  assert.equal(messages[7]!.content, "Both are back, so here is the note.", "the last answer was written with both results");
  const jobs = s.queuedFor(s.boss);
  assert.deepEqual(jobs.map((j) => j.status), ["succeeded", "succeeded"]);
  assert.equal(s.runs.filter((r) => r.model === "boss").length, 4);
});

test("a result that lands while the lead is mid-reply waits for the reply to end, and is not lost", async () => {
  const s = setup();
  const conversation = s.chat.start(LOCAL_OWNER, s.boss.id).id;
  const releaseBoss = gate();
  s.handlers.set("scout", () => ({ text: "SCOUT-RESULT" }));
  s.handlers.set("boss", async (req) => {
    if (latest(req.prompt, ["Please start", "Job "]) === "Please start") {
      await req.tools!.call("delegate", { bot: "Scout", task: "go" });
      await releaseBoss.opened;
      return { text: "Started, and still talking." };
    }
    return { text: req.prompt.includes("SCOUT-RESULT") ? "Got the result." : "?" };
  });
  stops.push(startWorker({ db: s.db, queue: s.queue, chat: s.chat }, 10));

  const reply = s.chat.send(LOCAL_OWNER, conversation, "Please start one.");
  await until("the result job to be queued", () => s.queuedFor(s.boss).length === 1);
  await wait(80);
  assert.notEqual(s.queuedFor(s.boss)[0]!.status, "failed", "a busy chat does not fail the message");
  assert.equal(s.runs.filter((r) => r.model === "boss").length, 1, "nothing ran in the chat while the reply was going");

  releaseBoss.open();
  await reply;
  await until("the result to be delivered", () => s.queuedFor(s.boss)[0]!.status === "succeeded");
  assert.equal(s.chat.messages(LOCAL_OWNER, conversation as ConversationId).at(-1)!.content, "Got the result.");
});

/** The chat page's server over the setup's chat, so a test sends messages the way the page does. Returns its address. */
async function serve(s: ReturnType<typeof setup>): Promise<string> {
  const unused = (): never => {
    throw new Error("not used by these tests");
  };
  const queue = createQueue(s.db);
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(s.db),
    bots: s.bots,
    chat: s.chat,
    settings: createSettingsApi({ vault: s.vault, bots: s.bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } }),
    schedules: createSchedulesApi({ scheduler: createScheduler(s.db, queue, s.bots) }),
    approvals: createApprovalsApi({ db: s.db, bots: s.bots }),
    search: createSearch(s.db),
    memories: createMemoriesApi({ memories: createMemories(s.db), bots: s.bots }),
    assets: {},
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  stops.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The lead starts a hand-off and holds its reply until `release`; a result and the owner's later message are each answered by name. */
function leadWithResult(s: ReturnType<typeof setup>) {
  const release = gate();
  s.handlers.set("scout", () => ({ text: "SCOUT-RESULT" }));
  s.handlers.set("boss", async (req) => {
    const newest = latest(req.prompt, ["Please start", "SCOUT-RESULT", "One more"]);
    if (newest === "Please start") {
      await req.tools!.call("delegate", { bot: "Scout", task: "go" });
      await release.opened;
      return { text: "Started." };
    }
    return { text: newest === "SCOUT-RESULT" ? "Got the result." : "Answer to one more." };
  });
  return release;
}

test("a message sent while a result waits for the lead's chat is accepted, and the result and the message are each answered", async () => {
  const s = setup();
  const base = await serve(s);
  const conversation = s.chat.start(LOCAL_OWNER, s.boss.id).id;
  const releaseBoss = leadWithResult(s);
  stops.push(startWorker({ db: s.db, queue: s.queue, chat: s.chat }, 10));

  const first = s.chat.send(LOCAL_OWNER, conversation, "Please start one.");
  await until("the result job to be queued", () => s.queuedFor(s.boss).length === 1);
  const second = await fetch(`${base}/api/conversations/${conversation}/messages?stream=0`, {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: base },
    body: JSON.stringify({ content: "One more thing." }),
  });
  assert.equal(second.status, 202, "the message is accepted, not refused with 409");
  const { turn } = (await second.json()) as { turn: number };
  assert.deepEqual(
    s.chat.replies(LOCAL_OWNER).filter((r) => r.turn === turn).map((r) => r.waiting),
    [WAITING_FOR_JOB],
    "the page is told why the message waits",
  );
  await wait(50);
  assert.equal(s.runs.filter((r) => r.model === "boss").length, 1, "neither the result nor the new message runs while the first reply goes on");

  releaseBoss.open();
  await first;
  await until("the result and the message to be answered", () => s.chat.messages(LOCAL_OWNER, conversation).length === 6);
  assert.equal(s.queuedFor(s.boss)[0]!.status, "succeeded");
  const prompts = s.runs.filter((r) => r.model === "boss").map((r) => latest(r.req.prompt, ["Please start", "SCOUT-RESULT", "One more"]));
  assert.deepEqual(prompts, ["Please start", "SCOUT-RESULT", "One more"], "the result goes first, as soon as the first reply ends");
  const resultRun = s.runs.filter((r) => r.model === "boss")[1]!.req.prompt;
  assert.match(resultRun, /Leave them to those replies:\n- One more thing\./, "the result's run leaves the waiting message to its own reply");
  const shown = s.chat.messages(LOCAL_OWNER, conversation).map((m) => (m.role === "user" && m.content.includes("SCOUT-RESULT") ? "user: <result>" : `${m.role}: ${m.content}`));
  assert.deepEqual(shown, [
    "user: Please start one.",
    "assistant: Started.",
    "user: One more thing.",
    "assistant: Answer to one more.",
    "user: <result>",
    "assistant: Got the result.",
  ], "each reply is stored under its own message");
});

test("a message waiting behind a result can be stopped, keeps no reply, and the result still runs", async () => {
  const s = setup();
  const conversation = s.chat.start(LOCAL_OWNER, s.boss.id).id;
  const releaseBoss = leadWithResult(s);
  stops.push(startWorker({ db: s.db, queue: s.queue, chat: s.chat }, 10));
  const events: string[] = [];
  stops.push(s.chat.subscribe(LOCAL_OWNER, (e) => events.push(e.type === "started" ? `started${e.reply.waiting ? " waiting" : ""}` : e.type === "ended" ? `ended ${e.outcome}` : e.type)));

  const first = s.chat.send(LOCAL_OWNER, conversation, "Please start one.");
  await until("the result job to be queued", () => s.queuedFor(s.boss).length === 1);
  let turn = 0;
  const second = s.chat.send(LOCAL_OWNER, conversation, "One more thing.", { onStart: (u) => (turn = u.id) });
  assert.ok(turn > 0, "the waiting message is stored at once");
  assert.equal(s.chat.stop(LOCAL_OWNER, conversation, turn), true);
  await assert.rejects(second, { code: "stopped" });

  releaseBoss.open();
  await first;
  await until("the result to be answered", () => s.queuedFor(s.boss)[0]!.status === "succeeded");
  assert.deepEqual(s.chat.messages(LOCAL_OWNER, conversation).map((m) => m.content).filter((c) => !c.includes("SCOUT-RESULT")), ["Please start one.", "Started.", "One more thing.", "Got the result."]);
  assert.deepEqual(events, ["started", "started waiting", "ended stopped", "ended done", "started", "ended done"]);
});

test("a message waiting behind a run that ends without answering starts on its own", async () => {
  const s = setup();
  const conversation = s.chat.start(LOCAL_OWNER, s.boss.id).id;
  s.handlers.set("boss", () => ({ text: "Answer to one more." }));
  const job = s.queue.enqueue({ ownerId: LOCAL_OWNER, botId: s.boss.id, prompt: "a result", source: "wake", conversationId: conversation as ConversationId });

  const reply = s.chat.send(LOCAL_OWNER, conversation, "One more thing.");
  await wait(50);
  assert.equal(s.runs.length, 0, "the message waits while the run is queued");
  s.queue.failUnstarted({ ownerId: LOCAL_OWNER, id: job.id, error: "cancelled from the bell" });
  assert.equal((await reply).assistant.content, "Answer to one more.");
});
