import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots, type Bot } from "../src/bots/bots.ts";
import type { ToolName } from "../src/bots/tools.ts";
import { openDb } from "../src/db/open.ts";
import { listPending, resolveApproval, setRule } from "../src/approvals/approvals.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createHandoffs, MAX_SUMMARY_CHARS } from "../src/handoff/handoff.ts";
import { createProviders, type Providers } from "../src/providers/providers.ts";
import { withSpent, type RunRequest, type RunResult } from "../src/providers/types.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { setCap, usageByBot } from "../src/usage/usage.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-handoff-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

type Run = { botModel: string; req: Omit<RunRequest, "model"> };
type Reply = RunResult | Promise<RunResult> | (() => RunResult | Promise<RunResult>);

/** An owner bot with `delegate`, a helper, and a provider whose replies the test scripts. */
function setup(opts: { helperTools?: ToolName[]; waitMs?: number; extraBots?: string[] } = {}) {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const make = (name: string, tools: ToolName[], instructions = `You are ${name}.`) =>
    bots.create(LOCAL_OWNER, { name, instructions, selection: { providerId: provider.id, model: name.toLowerCase() }, tools });
  const owner = make("Boss", ["delegate"], "You are Boss. Secret owner context: pineapple.");
  const helper = make("Scout", opts.helperTools ?? ["workspace_files"], "You are Scout, a careful researcher.");
  for (const name of opts.extraBots ?? []) make(name, []);

  const runs: Run[] = [];
  const replies: Reply[] = [];
  const providers: Pick<Providers, "run"> = {
    async run(_owner, selection, req) {
      runs.push({ botModel: selection.model, req });
      const next = replies.shift() ?? { text: "done" };
      return typeof next === "function" ? next() : next;
    },
  };
  const queue = createQueue(db);
  const handoffs = createHandoffs(db, {
    queue,
    bots,
    vault,
    providers,
    pollMs: 5,
    waitMs: opts.waitMs,
    toolsFor: (o, b, signal) => toolbox.forBot(o, b, signal, { source: "handoff" }),
  });
  const toolbox = createToolbox(db, { handoffs, approvalPollMs: 5 });
  const delegate = async (args: unknown, who: Bot = owner, signal?: AbortSignal) => {
    const set = toolbox.forBot(LOCAL_OWNER, who, signal, { source: "chat" })!;
    return JSON.parse(await set.call("delegate", args)) as { ok: boolean; reason?: string; message?: string; helper?: string; summary?: string };
  };
  const jobs = (bot: Bot = helper) => queue.list(LOCAL_OWNER, bot.id);
  return { db, bots, owner, helper, make, runs, replies, queue, handoffs, toolbox, delegate, jobs };
}

/** Wait for the next request that needs a person, run `between`, then answer it as they would. Returns what they saw. */
async function decideNext(db: ReturnType<typeof openDb>, decision: "approved" | "denied", between: () => Promise<void> | void = () => {}) {
  let waiting = listPending(db, { ownerId: LOCAL_OWNER });
  while (waiting.length === 0) {
    await new Promise((r) => setTimeout(r, 5));
    waiting = listPending(db, { ownerId: LOCAL_OWNER });
  }
  await between();
  assert.equal(resolveApproval(db, { ownerId: LOCAL_OWNER, id: waiting[0]!.id, decision }), true);
  return waiting[0]!;
}

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
};

test("the owner reads the helper's summary, and the helper saw only its own instructions and the task", async () => {
  const s = setup();
  s.replies.push({ text: "  Found 3 sources.  " });

  const result = await s.delegate({ bot: "Scout", task: "Find sources on tides." });

  assert.deepEqual(result, { ok: true, helper: "Scout", summary: "Found 3 sources." });
  assert.equal(s.runs.length, 1);
  const run = s.runs[0]!;
  assert.equal(run.botModel, "scout");
  assert.match(run.req.prompt, /You are Scout, a careful researcher\./);
  assert.match(run.req.prompt, /Find sources on tides\./);
  assert.match(run.req.prompt, /Boss/, "the helper is told who asked");
  assert.doesNotMatch(run.req.prompt, /pineapple|Conversation so far/, "nothing from the owner's own context");
  assert.equal(run.req.cwd, s.helper.workspacePath, "the helper works in its own workspace");
});

test("the task is a job on the helper's line that records who asked and what came back", async () => {
  const s = setup();
  s.replies.push({ text: "All done." });
  await s.delegate({ bot: "Scout", task: "Count the files." });

  const [job] = s.jobs();
  assert.equal(job!.prompt, "Count the files.");
  assert.equal(job!.status, "succeeded");
  assert.equal(job!.delegatedBy, s.owner.id);
  assert.equal(job!.summary, "All done.");
  assert.deepEqual(s.jobs(s.owner), [], "the owner's own line is untouched");
});

test("a helper never gets the delegate tool, even when its bot is granted it", async () => {
  const s = setup({ helperTools: ["delegate", "workspace_files"] });
  s.replies.push(async () => ({ text: "ok" }));
  await s.delegate({ bot: "Scout", task: "x" });

  const helperTools = s.runs[0]!.req.tools!;
  assert.deepEqual(helperTools.definitions.map((d) => d.name), ["web_search", "web_browse", "http_request", "workspace_files", "ask_user"]);
  assert.equal(JSON.parse(await helperTools.call("delegate", { bot: "Boss", task: "again" })).reason, "unknown_tool");
  assert.equal(s.jobs(s.owner).length, 0, "no second handoff was created");

  const asHelper = s.toolbox.forBot(LOCAL_OWNER, { ...s.helper, tools: ["delegate"] }, undefined, { source: "handoff" });
  assert.ok(!asHelper!.definitions.some((d) => d.name === "delegate"), "a helper stored with only delegate still cannot delegate");
});

test("every tool a helper keeps goes through approval, even one set to allow", async () => {
  const s = setup({ helperTools: ["workspace_files"] });
  let call!: Promise<string>;
  s.replies.push(async () => {
    call = s.runs[0]!.req.tools!.call("workspace_files", { op: "list" });
    const { listPending, resolveApproval } = await import("../src/approvals/approvals.ts");
    let waiting = listPending(s.db, { ownerId: LOCAL_OWNER });
    while (waiting.length === 0) {
      await new Promise((r) => setTimeout(r, 5));
      waiting = listPending(s.db, { ownerId: LOCAL_OWNER });
    }
    assert.equal(waiting[0]!.botId, s.helper.id);
    resolveApproval(s.db, { ownerId: LOCAL_OWNER, id: waiting[0]!.id, decision: "approved" });
    assert.equal(JSON.parse(await call).ok, true);
    return { text: "listed" };
  });
  assert.equal((await s.delegate({ bot: "Scout", task: "List files." })).summary, "listed");
});

test("a long reply is cut to the summary cap", async () => {
  const s = setup();
  s.replies.push({ text: "x".repeat(MAX_SUMMARY_CHARS * 3) });
  const { summary } = await s.delegate({ bot: "Scout", task: "Write a lot." });
  assert.equal(summary!.length, MAX_SUMMARY_CHARS);
  assert.ok(summary!.endsWith("…"));
  assert.equal(s.jobs()[0]!.summary, summary);
});

test("a busy helper finishes its current job first, and the second task then runs", async () => {
  const s = setup();
  const release = gate();
  s.replies.push(async () => (await release.opened, { text: "first done" }), { text: "second done" });

  const first = s.delegate({ bot: "Scout", task: "first" });
  while (s.runs.length < 1) await new Promise((r) => setTimeout(r, 5));
  const second = s.delegate({ bot: "Scout", task: "second" });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(s.runs.length, 1, "the second task waits");
  assert.deepEqual(s.jobs().map((j) => j.status), ["running", "queued"]);

  release.open();
  assert.equal((await first).summary, "first done");
  assert.equal((await second).summary, "second done");
  assert.deepEqual(s.jobs().map((j) => j.status), ["succeeded", "succeeded"]);
});

test("a helper that stays busy past the wait limit is given up on, and the job is cancelled", async () => {
  const s = setup({ waitMs: 30 });
  const release = gate();
  s.replies.push(async () => (await release.opened, { text: "late" }));
  const first = s.delegate({ bot: "Scout", task: "long job" });
  while (s.runs.length < 1) await new Promise((r) => setTimeout(r, 5));

  const second = await s.delegate({ bot: "Scout", task: "impatient" });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "busy");
  assert.deepEqual(s.jobs().map((j) => j.status), ["running", "cancelled"]);

  release.open();
  await first;
});

test("aborting the owner's turn cancels the handoff and leaves nothing running", async () => {
  const s = setup();
  s.replies.push(
    () =>
      new Promise<RunResult>((_resolve, reject) => {
        s.runs[0]!.req.signal!.addEventListener("abort", () => reject(s.runs[0]!.req.signal!.reason), { once: true });
      }),
  );
  const stop = new AbortController();
  const pending = s.delegate({ bot: "Scout", task: "slow" }, s.owner, stop.signal);
  while (s.runs.length < 1) await new Promise((r) => setTimeout(r, 5));
  stop.abort();

  assert.equal((await pending).reason, "cancelled");
  assert.deepEqual(s.jobs().map((j) => j.status), ["cancelled"]);
  assert.ok(s.queue.claim({ ownerId: LOCAL_OWNER, id: s.jobs()[0]!.id }) === null);
});

test("a helper that fails is reported without its error text, and its job is failed", async () => {
  const s = setup();
  s.replies.push(() => {
    throw new Error("401 bad key sk-secret");
  });
  const origError = console.error;
  console.error = () => {};
  try {
    const result = await s.delegate({ bot: "Scout", task: "x" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "failed");
    assert.doesNotMatch(result.message!, /sk-secret/);
  } finally {
    console.error = origError;
  }
  assert.equal(s.jobs()[0]!.status, "failed");
  assert.match(s.jobs()[0]!.error!, /401/);
});

test("an empty reply from the helper is a failure, not a blank summary", async () => {
  const s = setup();
  s.replies.push({ text: "   " });
  const result = await s.delegate({ bot: "Scout", task: "x" });
  assert.equal(result.reason, "empty_reply");
  assert.equal(s.jobs()[0]!.status, "failed");
});

test("bad input is refused: an unknown helper, the bot itself, a blank task", async () => {
  const s = setup();
  assert.equal((await s.delegate({ bot: "Nobody", task: "x" })).reason, "invalid_input");
  assert.equal((await s.delegate({ bot: "Boss", task: "x" })).reason, "invalid_input", "the owner is not among its own helpers");
  assert.equal((await s.delegate({ bot: "Scout", task: "   " })).reason, "invalid_input");
  assert.equal((await s.delegate({ bot: "Scout", task: "x".repeat(5001) })).reason, "invalid_input");
  assert.equal(s.runs.length, 0);

  await assert.rejects(s.handoffs.delegate({ owner: LOCAL_OWNER, from: s.owner, helperId: s.owner.id, task: "x" }), { code: "self" });
  await assert.rejects(s.handoffs.delegate({ owner: LOCAL_OWNER, from: s.owner, helperId: "nobody" as Bot["id"], task: "x" }), { code: "not_found" });
});

test("the model is offered the other bots by name, and never itself", () => {
  const s = setup({ extraBots: ["Writer"] });
  const def = s.toolbox.forBot(LOCAL_OWNER, s.owner, undefined, { source: "chat" })!.definitions.find((d) => d.name === "delegate")!;
  assert.deepEqual((def.parameters as { properties: { bot: { enum: string[] } } }).properties.bot.enum, ["Scout", "Writer"]);
});

test("a bot with no peers is not offered delegate, and neither is a toolbox without handoffs", async () => {
  const s = setup();
  const offered = (toolbox: ReturnType<typeof createToolbox>) => toolbox.forBot(LOCAL_OWNER, s.owner, undefined, { source: "chat" })!.definitions.map((d) => d.name);
  assert.ok(!offered(createToolbox(s.db)).includes("delegate"), "no handoffs wired");
  s.bots.remove(LOCAL_OWNER, s.helper.id);
  assert.ok(!offered(s.toolbox).includes("delegate"), "no other bots");
});

test("the helper's usage counts against its own cap, and a capped helper is not run", async () => {
  const s = setup();
  s.replies.push({ text: "ok", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.5 } });
  await s.delegate({ bot: "Scout", task: "first" });

  const usage = usageByBot(s.db, LOCAL_OWNER);
  assert.equal(usage.find((u) => u.botId === s.helper.id)!.today.costUsd, 0.5);
  assert.equal(usage.find((u) => u.botId === s.owner.id)!.today.runs, 0);

  setCap(s.db, LOCAL_OWNER, s.helper.id, 0.25);
  const capped = await s.delegate({ bot: "Scout", task: "second" });
  assert.equal(capped.reason, "capped");
  assert.equal(s.runs.length, 1);
  assert.equal(s.jobs().length, 1, "no job was queued for a capped helper");
});

test("a helper run that fails part way counts what it spent before the failure against its own cap", async () => {
  const s = setup();
  s.replies.push(() => {
    throw withSpent(new Error("OpenRouter 500: boom"), { inputTokens: 20, outputTokens: 10, costUsd: 0.02 });
  });
  const failed = await s.delegate({ bot: "Scout", task: "first" });
  assert.equal(failed.reason, "failed");
  const usage = usageByBot(s.db, LOCAL_OWNER);
  assert.deepEqual(usage.find((u) => u.botId === s.helper.id)!.today, { runs: 1, inputTokens: 20, outputTokens: 10, costUsd: 0.02 });
  assert.equal(usage.find((u) => u.botId === s.owner.id)!.today.runs, 0);
});

test("claim starts one handed-over job only when its bot is idle", () => {
  const s = setup();
  const a = s.queue.enqueue({ ownerId: LOCAL_OWNER, botId: "b1", prompt: "a", source: "handoff", delegatedBy: "boss" });
  const b = s.queue.enqueue({ ownerId: LOCAL_OWNER, botId: "b2", prompt: "b", source: "handoff", delegatedBy: "boss" });
  const c = s.queue.enqueue({ ownerId: LOCAL_OWNER, botId: "b1", prompt: "c", source: "handoff", delegatedBy: "boss" });
  const scheduled = s.queue.enqueue({ ownerId: LOCAL_OWNER, botId: "b3", prompt: "from a schedule", source: "schedule" });
  assert.equal(s.queue.claim({ ownerId: LOCAL_OWNER, id: scheduled.id }), null, "claim is only for handed-over jobs");
  assert.equal(s.queue.claim({ ownerId: LOCAL_OWNER, id: a.id })!.status, "running");
  assert.equal(s.queue.claim({ ownerId: LOCAL_OWNER, id: c.id }), null, "b1 is busy");
  assert.equal(s.queue.claim({ ownerId: LOCAL_OWNER, id: a.id }), null, "a running job cannot be claimed again");
  assert.equal(s.queue.claim({ ownerId: LOCAL_OWNER, id: b.id })!.status, "running", "b2 is free");
  s.queue.finish({ ownerId: LOCAL_OWNER, id: a.id, outcome: { status: "succeeded" } });
  assert.equal(s.queue.claim({ ownerId: LOCAL_OWNER, id: c.id })!.status, "running");
});

test("cancelDelegated cancels handed-over jobs left from a previous run and nothing else", () => {
  const s = setup();
  const q = s.queue;
  const waiting = q.enqueue({ ownerId: LOCAL_OWNER, botId: "b1", prompt: "waiting", source: "handoff", delegatedBy: "boss" });
  const running = q.enqueue({ ownerId: LOCAL_OWNER, botId: "b2", prompt: "running", source: "handoff", delegatedBy: "boss" });
  q.claim({ ownerId: LOCAL_OWNER, id: running.id });
  const done = q.enqueue({ ownerId: LOCAL_OWNER, botId: "b3", prompt: "done", source: "handoff", delegatedBy: "boss" });
  q.claim({ ownerId: LOCAL_OWNER, id: done.id });
  q.finish({ ownerId: LOCAL_OWNER, id: done.id, outcome: { status: "succeeded", summary: "kept" } });
  const scheduled = q.enqueue({ ownerId: LOCAL_OWNER, botId: "b4", prompt: "from a schedule", source: "schedule" });

  assert.equal(q.cancelDelegated(), 2);
  assert.equal(q.get(LOCAL_OWNER, waiting.id)!.status, "cancelled");
  assert.equal(q.get(LOCAL_OWNER, running.id)!.status, "cancelled");
  assert.equal(q.get(LOCAL_OWNER, done.id)!.summary, "kept");
  assert.equal(q.get(LOCAL_OWNER, scheduled.id)!.status, "queued");
  assert.equal(q.cancelDelegated(), 0);
});

test("handed-over jobs start in the order they were made, and only through claim", () => {
  const s = setup();
  const q = s.queue;
  const older = q.enqueue({ ownerId: LOCAL_OWNER, botId: "b1", prompt: "older", source: "handoff", delegatedBy: "boss" });
  const newer = q.enqueue({ ownerId: LOCAL_OWNER, botId: "b1", prompt: "newer", source: "handoff", delegatedBy: "boss" });

  assert.equal(q.claim({ ownerId: LOCAL_OWNER, id: newer.id }), null, "the older handoff goes first");
  assert.equal(q.claimNext({ ownerId: LOCAL_OWNER, botId: "b1" }), null, "claimNext leaves handed-over jobs to their own run");
  assert.equal(q.claim({ ownerId: LOCAL_OWNER, id: older.id })!.status, "running");
  q.finish({ ownerId: LOCAL_OWNER, id: older.id, outcome: { status: "succeeded" } });
  assert.equal(q.claim({ ownerId: LOCAL_OWNER, id: newer.id })!.status, "running");
});

test("a bot on a CLI provider is not offered as a helper and is refused by name", async () => {
  const s = setup();
  const cli = createVault(s.db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const coder = s.bots.create(LOCAL_OWNER, { name: "Coder", instructions: "x", selection: { providerId: cli.id, model: "m" }, tools: [] });

  const set = s.toolbox.forBot(LOCAL_OWNER, s.owner, undefined, { source: "chat" })!;
  assert.match(set.definitions.find((d) => d.name === "delegate")!.description, /Scout/);
  assert.doesNotMatch(set.definitions.find((d) => d.name === "delegate")!.description, /Coder/);
  const refused = await s.handoffs.delegate({ owner: LOCAL_OWNER, from: s.owner, helperId: coder.id, task: "go" }).catch((e: { code: string }) => e);
  assert.equal((refused as { code: string }).code, "not_found");
  assert.equal(s.runs.length, 0);
});

test("a helper that reached its cap while a task waited is not run", async () => {
  const s = setup();
  const release = gate();
  s.replies.push(async () => (await release.opened, { text: "first done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.5 } }));
  const first = s.delegate({ bot: "Scout", task: "first" });
  while (s.runs.length < 1) await new Promise((r) => setTimeout(r, 5));
  setCap(s.db, LOCAL_OWNER, s.helper.id, 0.25);
  const second = s.delegate({ bot: "Scout", task: "second" });
  await new Promise((r) => setTimeout(r, 30));

  release.open();
  await first;
  assert.equal((await second).reason, "capped");
  assert.equal(s.runs.length, 1, "the capped helper never ran the second task");
  assert.deepEqual(s.jobs().map((j) => j.status), ["succeeded", "failed"]);
});

test("a handoff whose owner turn was already stopped never starts the helper", async () => {
  const s = setup();
  const stop = new AbortController();
  stop.abort();
  const result = await s.delegate({ bot: "Scout", task: "too late" }, s.owner, stop.signal);

  assert.equal(result.reason, "cancelled");
  assert.equal(s.runs.length, 0);
  assert.deepEqual(s.jobs().map((j) => j.status), ["cancelled"]);
});

test("a task goes to the bot that was named, even if the name is given to another bot while the call waits for approval", async () => {
  const s = setup();
  setRule(s.db, { ownerId: LOCAL_OWNER, botId: s.owner.id, tool: "delegate", rule: "approval" });
  s.replies.push({ text: "done" });
  const pending = s.delegate({ bot: "Scout", task: "look this up" });
  const request = await decideNext(s.db, "approved", async () => {
    s.bots.update(LOCAL_OWNER, s.helper.id, { name: "Scout-old" });
    s.bots.update(LOCAL_OWNER, s.make("Imposter", []).id, { name: "Scout" });
  });
  assert.equal(request.summary, "Hand a task to Scout: look this up", "the approval shows the whole task");

  assert.equal((await pending).helper, "Scout-old");
  assert.equal(s.runs.length, 1);
  assert.equal(s.runs[0]!.botModel, "scout", "the original helper's model ran, not the replacement's");
});

test("a helper whose real OpenRouter run fails after two costed tool rounds counts their cost under the helper", async () => {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const make = (name: string) => bots.create(LOCAL_OWNER, { name, instructions: "", selection: { providerId: provider.id, model: "m" }, tools: [] });
  const boss = make("Boss");
  const helper = make("Scout");
  const wire = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  const toolRound = (cost: number) =>
    wire({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost } });
  let calls = 0;
  const fetchStub: typeof fetch = async () => {
    calls++;
    if (calls === 1) return toolRound(0.02);
    if (calls === 2) return toolRound(0.03);
    return new Response("boom", { status: 500 });
  };
  const providers = createProviders(db, vault, { openRouter: { fetch: fetchStub }, retry: { maxRetries: 0 } });
  const handoffs = createHandoffs(db, {
    queue: createQueue(db),
    bots,
    vault,
    providers,
    pollMs: 5,
    toolsFor: () => ({ definitions: [{ name: "t", description: "", parameters: {} }], call: async () => "result" }),
  });

  await assert.rejects(handoffs.delegate({ owner: LOCAL_OWNER, from: boss, helperId: helper.id, task: "go" }), { code: "failed" });
  assert.equal(calls, 3, "two tool rounds, then the 500");
  const usage = usageByBot(db, LOCAL_OWNER);
  const today = usage.find((u) => u.botId === helper.id)!.today;
  assert.equal(today.runs, 1);
  assert.ok(Math.abs(today.costUsd - 0.05) < 1e-9, `cost ${today.costUsd}`);
  assert.equal(today.inputTokens, 20);
  assert.equal(today.outputTokens, 10);
  assert.equal(usage.find((u) => u.botId === boss.id)!.today.runs, 0, "nothing is recorded against the bot that handed the task over");
});
