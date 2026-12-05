import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asksForEveryTool,
  checkTool,
  clearRule,
  DEFAULT_APPROVAL_TTL_MS,
  expireAllPending,
  getApproval,
  listPending,
  resolveApproval,
  setRule,
  type Risk,
  type Rule,
  type RunSource,
} from "../src/approvals/approvals.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createQueue, type JobSource, type JobStatus, type Outcome } from "../src/queue/queue.ts";
import { eachCase, type Rng } from "./fixtures/seeded.ts";

// Random sequences of queue and approval operations run against the real SQLite-backed modules and a plain
// in-memory model. After every step the two must agree and every invariant listed in the header of
// src/queue/queue.ts and src/approvals/approvals.ts must hold. Seeds come from test/fixtures/seeded.ts.

const owner = LOCAL_OWNER;
const MINUTE = 60_000;
const BOTS = ["b1", "b2", "b3"];
const TOOLS = ["read_file", "send_email", "http_request"];
const RISKS: (Risk | undefined)[] = [undefined, "local", "internet", "irreversible"];
const SOURCES: RunSource[] = ["chat", "schedule", "wake", "watch", "trigger", "handoff"];
const JOB_SOURCES: JobSource[] = ["schedule", "wake", "watch", "trigger", "handoff"];
const TERMINAL: JobStatus[] = ["succeeded", "failed", "cancelled"];
const ACTIVE: JobStatus[] = ["running", "awaiting_approval"];
const T0 = Date.parse("2026-01-01T12:00:00.000Z");

type ModelJob = { id: number; botId: string; status: JobStatus; delegated: boolean; approvalId: number | null };
type ModelApproval = { id: number; status: "pending" | "approved" | "denied" | "timed_out"; createdAt: number; expiresAt: number };
type Op = (typeof OPS)[number];

const OPS = ["enqueue", "claimNext", "claim", "finish", "park", "resume", "ask", "resolve", "get", "list", "rule", "tick", "restart", "recover"] as const;
const WEIGHTS: Record<Op, number> = { enqueue: 18, claimNext: 14, claim: 6, finish: 14, park: 5, resume: 4, ask: 12, resolve: 10, get: 4, list: 3, rule: 4, tick: 8, restart: 3, recover: 2 };

const weighted = (r: Rng): Op => {
  let n = r.int(Object.values(WEIGHTS).reduce((a, b) => a + b, 0));
  for (const op of OPS) if ((n -= WEIGHTS[op]) < 0) return op;
  return OPS[0];
};

function run(r: Rng, steps: number): void {
  const db = openDb(":memory:");
  const finished = new Map<number, number>();
  const queue = createQueue(db, { onFinish: (job) => finished.set(job.id, (finished.get(job.id) ?? 0) + 1) });

  const jobs = new Map<number, ModelJob>();
  const approvals = new Map<number, ModelApproval>();
  const rules = new Map<string, Rule>();
  const terminalSince = new Map<number, JobStatus>();
  const decidedSince = new Map<number, string>();
  let clock = T0;
  const trace: string[] = [];
  const note = (s: string) => trace.push(s);

  const jobList = (): ModelJob[] => [...jobs.values()];
  const active = (bot: string) => jobList().filter((j) => j.botId === bot && ACTIVE.includes(j.status));
  const queued = (bot: string) => jobList().filter((j) => j.botId === bot && j.status === "queued").sort((a, b) => a.id - b.id);
  const pickJob = (): number => (jobs.size === 0 || r.chance(0.05) ? 9999 : r.pick(jobList()).id);
  const pickApproval = (): number => (approvals.size === 0 || r.chance(0.05) ? 9999 : r.pick([...approvals.values()]).id);

  const expireDue = () => {
    for (const a of approvals.values()) if (a.status === "pending" && a.expiresAt <= clock) a.status = "timed_out";
  };
  const finishJob = (id: number, outcome: Outcome["status"]): ModelJob | null => {
    const j = jobs.get(id);
    const from: Record<Outcome["status"], JobStatus[]> = { succeeded: ["running"], failed: ["running", "awaiting_approval"], cancelled: ["queued", "running", "awaiting_approval"] };
    if (!j || !from[outcome].includes(j.status)) return null;
    j.status = outcome;
    return j;
  };

  const check = (): void => {
    for (const bot of BOTS) {
      const real = queue.list(owner, bot);
      assert.deepEqual(real.map((j) => [j.id, j.status]), jobList().filter((j) => j.botId === bot).sort((a, b) => a.id - b.id).map((j) => [j.id, j.status]), "queue and model disagree");
      assert.ok(real.filter((j) => ACTIVE.includes(j.status)).length <= 1, `${bot} has two active jobs`);
      for (const j of real) {
        assert.equal(j.status === "failed", j.error !== null, `job ${j.id}: error is set exactly when failed`);
        const before = terminalSince.get(j.id);
        if (before) assert.equal(j.status, before, `job ${j.id} left its terminal status ${before}`);
        if (TERMINAL.includes(j.status)) terminalSince.set(j.id, j.status);
        assert.equal(finished.get(j.id) ?? 0, TERMINAL.includes(j.status) ? 1 : 0, `job ${j.id} (${j.status}) reached a terminal status ${finished.get(j.id) ?? 0} times`);
      }
    }
    const rows = db.prepare("SELECT id, status, created_at, expires_at, decided_at FROM approvals ORDER BY id").all() as { id: number; status: string; created_at: string; expires_at: string; decided_at: string | null }[];
    assert.deepEqual(rows.map((a) => [a.id, a.status]), [...approvals.values()].map((a) => [a.id, a.status]), "approvals and model disagree");
    for (const a of rows) {
      const before = decidedSince.get(a.id);
      if (before) assert.equal(a.status, before, `approval ${a.id} changed after it was ${before}`);
      if (a.status !== "pending") decidedSince.set(a.id, a.status);
      assert.equal(a.decided_at === null, a.status === "pending", `approval ${a.id}: decided_at is set exactly when it is no longer pending`);
      if (a.status === "approved" || a.status === "denied") assert.ok(Date.parse(a.decided_at!) < Date.parse(a.expires_at), `approval ${a.id} was answered at or after its deadline`);
    }
  };

  try {
    for (let step = 0; step < steps; step++) {
      const op = weighted(r);
      switch (op) {
        case "enqueue": {
          const botId = r.pick(BOTS);
          const source = r.pick(JOB_SOURCES);
          const job = queue.enqueue(source === "handoff" ? { ownerId: owner, botId, prompt: "p", source, delegatedBy: "boss" } : { ownerId: owner, botId, prompt: "p", source });
          assert.ok([...jobs.keys()].every((id) => id < job.id), "ids grow, so the order of ids is the order of the line");
          jobs.set(job.id, { id: job.id, botId, status: "queued", delegated: source === "handoff", approvalId: null });
          note(`enqueue ${botId} ${source} -> ${job.id}`);
          break;
        }
        case "claimNext": {
          const botId = r.pick(BOTS);
          const oldest = queued(botId)[0];
          const expected = active(botId).length === 0 && oldest && !oldest.delegated ? oldest : null;
          const got = queue.claimNext({ ownerId: owner, botId });
          assert.equal(got?.id ?? null, expected?.id ?? null, `claimNext ${botId}`);
          if (got) {
            assert.ok(queued(botId).every((j) => j.id >= got.id), "a job started while an older one for its bot was still queued");
            jobs.get(got.id)!.status = "running";
          }
          note(`claimNext ${botId} -> ${got?.id ?? null}`);
          break;
        }
        case "claim": {
          const id = pickJob();
          const j = jobs.get(id);
          const olderHandoff = j && queued(j.botId).some((o) => o.delegated && o.id < j.id);
          const expected = j && j.status === "queued" && j.delegated && active(j.botId).length === 0 && !olderHandoff;
          const got = queue.claim({ ownerId: owner, id });
          assert.equal(got !== null, !!expected, `claim ${id}`);
          if (got) j!.status = "running";
          note(`claim ${id} -> ${got !== null}`);
          break;
        }
        case "finish": {
          const id = pickJob();
          const status = r.pick<Outcome["status"]>(["succeeded", "failed", "cancelled"]);
          const outcome: Outcome = status === "failed" ? { status, error: "boom" } : { status };
          const got = queue.finish({ ownerId: owner, id, outcome });
          const expected = finishJob(id, status);
          assert.equal(got?.status ?? null, expected?.status ?? null, `finish ${id} ${status}`);
          note(`finish ${id} ${status} -> ${got !== null}`);
          break;
        }
        case "park": {
          const id = pickJob();
          const approvalId = pickApproval();
          const j = jobs.get(id);
          const expected = j?.status === "running";
          assert.equal(queue.awaitApproval({ ownerId: owner, id, approvalId }), expected, `awaitApproval ${id}`);
          if (expected) Object.assign(j!, { status: "awaiting_approval", approvalId });
          note(`park ${id} on ${approvalId} -> ${expected}`);
          break;
        }
        case "resume": {
          const id = pickJob();
          const j = jobs.get(id);
          const expected = j?.status === "awaiting_approval";
          assert.equal(queue.resume({ ownerId: owner, id }), expected, `resume ${id}`);
          if (expected) j!.status = "running";
          note(`resume ${id} -> ${expected}`);
          break;
        }
        case "ask": {
          const botId = r.pick(BOTS);
          const tool = r.pick(TOOLS);
          const risk = r.pick(RISKS);
          const source = r.pick(SOURCES);
          const requireApproval = asksForEveryTool(source);
          const explicit = rules.get(`${botId}/${tool}`);
          const configured: Rule = explicit ?? (risk === undefined || risk !== "local" ? "approval" : "allow");
          const effective: Rule = configured === "allow" && requireApproval ? "approval" : configured;
          const ttl = r.chance(0.5) ? undefined : r.between(1, 40) * MINUTE;
          const verdict = checkTool(db, { ownerId: owner, botId, tool, risk, summary: "s", ttlMs: ttl, now: new Date(clock), requireApproval });
          assert.equal(verdict.outcome, effective === "approval" ? "pending" : effective, `ask ${tool} ${risk} ${source} rule=${explicit}`);
          if (explicit === "block") assert.equal(verdict.outcome, "block", "a block rule is never bypassed");
          if (requireApproval) assert.notEqual(verdict.outcome, "allow", `a ${source} run asks before every tool`);
          if (verdict.outcome === "pending") {
            const expiresAt = clock + (ttl ?? DEFAULT_APPROVAL_TTL_MS);
            assert.equal(Date.parse(verdict.expiresAt), expiresAt, "the deadline is the clock plus the ttl, 15 minutes by default");
            approvals.set(verdict.approvalId, { id: verdict.approvalId, status: "pending", createdAt: clock, expiresAt });
          }
          note(`ask ${tool} ${risk} ${source} -> ${verdict.outcome}`);
          break;
        }
        case "resolve": {
          const id = pickApproval();
          const decision = r.pick(["approved", "denied"] as const);
          expireDue();
          const a = approvals.get(id);
          const expected = a?.status === "pending";
          assert.equal(resolveApproval(db, { ownerId: owner, id, decision, now: new Date(clock) }), expected, `resolve ${id} ${decision}`);
          if (expected) a!.status = decision;
          note(`resolve ${id} ${decision} -> ${expected}`);
          break;
        }
        case "get": {
          const id = pickApproval();
          expireDue();
          assert.equal(getApproval(db, { ownerId: owner, id, now: new Date(clock) })?.status, approvals.get(id)?.status, `get ${id}`);
          note(`get ${id}`);
          break;
        }
        case "list": {
          expireDue();
          const expected = [...approvals.values()].filter((a) => a.status === "pending").map((a) => a.id);
          assert.deepEqual(listPending(db, { ownerId: owner, now: new Date(clock) }).map((a) => a.id), expected, "listPending");
          note("list");
          break;
        }
        case "rule": {
          const botId = r.pick(BOTS);
          const tool = r.pick(TOOLS);
          const key = `${botId}/${tool}`;
          if (r.chance(0.3)) {
            assert.equal(clearRule(db, { ownerId: owner, botId, tool }), rules.delete(key));
          } else {
            const rule = r.pick<Rule>(["allow", "approval", "block"]);
            setRule(db, { ownerId: owner, botId, tool, rule });
            rules.set(key, rule);
          }
          note(`rule ${key} -> ${rules.get(key)}`);
          break;
        }
        case "tick": {
          clock += r.chance(0.4) ? r.between(10, 20) * MINUTE : r.between(0, 5) * MINUTE;
          note(`tick -> +${(clock - T0) / MINUTE}min`);
          break;
        }
        case "restart": {
          const pending = [...approvals.values()].filter((a) => a.status === "pending").length;
          assert.equal(expireAllPending(db, new Date(clock)), pending, "expireAllPending closes exactly the pending requests");
          for (const a of approvals.values()) if (a.status === "pending") a.status = "timed_out";
          const delegated = jobList().filter((j) => j.delegated && (j.status === "queued" || ACTIVE.includes(j.status)));
          assert.equal(queue.failDelegated("interrupted by restart").length, delegated.length);
          for (const j of delegated) j.status = "failed";
          const stuck = jobList().filter((j) => ACTIVE.includes(j.status));
          assert.equal(queue.recover(), stuck.length, "recover requeues every active job");
          for (const j of stuck) j.status = "queued";
          for (const bot of BOTS) assert.equal(queue.list(owner, bot).filter((j) => ACTIVE.includes(j.status)).length, 0, "recover leaves no job running");
          assert.equal(queue.recover(), 0, "a second recover does nothing");
          note("restart");
          break;
        }
        case "recover": {
          const stuck = jobList().filter((j) => ACTIVE.includes(j.status));
          assert.equal(queue.recover(), stuck.length);
          for (const j of stuck) j.status = "queued";
          note("recover");
          break;
        }
      }
      check();
    }
  } catch (err) {
    const cause = err instanceof Error ? err : new Error(String(err));
    throw new Error(`${cause.message}\nlast steps:\n${trace.slice(-25).join("\n")}`, { cause });
  } finally {
    db.close();
  }
}

test("the queue and approvals agree with a plain model across random operation sequences, and every invariant holds after each step", async () => {
  await eachCase(20, (r) => run(r, 120));
});

test("a run nobody watches asks before every tool, and a chat or schedule follows the bot's rules", () => {
  assert.deepEqual(SOURCES.filter(asksForEveryTool).sort(), ["handoff", "trigger", "wake", "watch"]);
});

test("an invalid ttl is refused before any request is stored", () => {
  const db = openDb(":memory:");
  for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => checkTool(db, { ownerId: owner, botId: "b1", tool: "t", summary: "s", ttlMs }), RangeError);
  }
  assert.equal((db.prepare("SELECT count(*) AS n FROM approvals").get() as { n: number }).n, 0);
  db.close();
});
