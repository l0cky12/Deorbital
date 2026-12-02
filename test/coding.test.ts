import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { BOARD_COLUMNS, BRANCH_STATES, boardColumn, type BranchState, type JobStatus } from "../src/coding/board.ts";
import { CodingJobError } from "../src/coding/errors.ts";
import { createCodingJobs } from "../src/coding/jobs.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createProviders } from "../src/providers/providers.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const BOB = "bob" as OwnerId;
const AGENT = ["-c", "user.name=agent", "-c", "user.email=agent@example.test"];

let tmp: string;
let remote: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-coding-"));
  remote = join(tmp, "origin.git");
  const seed = join(tmp, "seed");
  git(tmp, "init", "--bare", "-b", "main", remote);
  git(tmp, "init", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "# test repo\n");
  mkdirSync(join(seed, "src"));
  writeFileSync(join(seed, "src", "app.txt"), "v1\n");
  git(seed, "add", "-A");
  git(seed, ...AGENT, "commit", "-m", "initial");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "origin", "main");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Run git, return trimmed stdout. Throws with git's message on failure. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
}
/** Try a push as the agent would, from inside a worktree. */
function tryPush(cwd: string, ...args: string[]): { ok: boolean; stderr: string } {
  try {
    git(cwd, "push", ...args);
    return { ok: true, stderr: "" };
  } catch (e) {
    return { ok: false, stderr: String((e as { stderr?: string }).stderr) };
  }
}
/** Every ref on the remote, as { ref: sha }. */
const remoteRefs = (): Record<string, string> =>
  Object.fromEntries(git(tmp, "ls-remote", remote).split("\n").filter(Boolean).map((l) => l.split("\t").reverse() as [string, string]));

/** A stand-in `gh`: logs each call, answers `pr view` from a state file, and `pr create` with a fixed address. */
function fakeGh() {
  const path = join(tmp, "gh");
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
let stdin = ""; try { stdin = fs.readFileSync(0, "utf8"); } catch {}
fs.appendFileSync(__filename + ".log", JSON.stringify({ argv, stdin, cwd: process.cwd() }) + "\\n");
const stateFile = __filename + ".state";
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
if (argv[0] === "pr" && argv[1] === "view") {
  if (!state.view) { process.stderr.write("no pull requests found"); process.exit(1); }
  console.log(JSON.stringify(state.view));
} else if (argv[0] === "pr" && argv[1] === "create") {
  if (state.createOutput !== undefined) { console.log(state.createOutput); process.exit(0); }
  const url = "https://example.test/acme/repo/pull/7";
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, view: { url, state: "OPEN" } }));
  console.log("Creating pull request...\\n" + url);
} else { process.stderr.write("unexpected gh call"); process.exit(2); }
`,
  );
  chmodSync(path, 0o755);
  return {
    path,
    set: (state: object) => writeFileSync(`${path}.state`, JSON.stringify(state)),
    calls: () => (existsSync(`${path}.log`) ? readFileSync(`${path}.log`, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; stdin: string; cwd: string }) : []),
  };
}

function setup(codexCommand?: string) {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const codex = vault.add(LOCAL_OWNER, { name: "codex", kind: "codex_cli" });
  const bobClaude = vault.add(BOB, { name: "claude", kind: "claude_cli" });
  const mkBot = (name: string, providerId = claude.id): Bot =>
    bots.create(LOCAL_OWNER, { name, instructions: "", selection: { providerId, model: "m" }, tools: [] });
  const gh = fakeGh();
  const jobs = createCodingJobs(db, bots, { ghCommand: gh.path });
  const providers = createProviders(db, vault, { codexCommand });
  return { db, bots, jobs, gh, mkBot, bot: mkBot("Coder"), codex, bobClaude, providers };
}

const input = (bot: Bot, over: Record<string, unknown> = {}) => ({ jobId: "1", botId: bot.id, prompt: "Add a greeting\n\nMore detail here.", repo: remote, ...over });
/** What the agent does: edit files in its worktree. */
const agentEdits = (dir: string, file = "src/app.txt", text = "v2\n") => writeFileSync(join(dir, file), text);

test("a coding job gets its own clone, worktree and branch, and nothing is pushed yet", async () => {
  const { jobs, bot } = setup();
  const mainBefore = remoteRefs()["refs/heads/main"];
  const job = await jobs.prepare(LOCAL_OWNER, input(bot));

  assert.equal(job.branch, "deorbital/job-1");
  assert.equal(job.state, "prepared");
  assert.equal(job.title, "Add a greeting");
  assert.equal(job.base, "main");
  assert.equal(job.baseSha, mainBefore);
  assert.equal(job.worktreePath, join(realpathSync(bot.workspacePath), "jobs", "1"));

  assert.equal(git(job.worktreePath, "rev-parse", "--is-inside-work-tree"), "true");
  assert.equal(git(job.worktreePath, "branch", "--show-current"), "deorbital/job-1");
  assert.equal(git(job.worktreePath, "rev-parse", "HEAD"), mainBefore, "it starts from origin's main");
  assert.equal(readFileSync(join(job.worktreePath, "README.md"), "utf8"), "# test repo\n");
  assert.match(git(job.worktreePath, "worktree", "list"), /jobs\/1\b.*deorbital\/job-1/);

  assert.ok(!existsSync(join(bot.workspacePath, ".git")), "the workspace itself stays a plain directory");
  assert.ok(existsSync(join(bot.workspacePath, "repo", ".git")));
  assert.deepEqual(Object.keys(remoteRefs()).sort(), ["HEAD", "refs/heads/main"], "no job branch exists on the remote yet");
  assert.deepEqual(jobs.get(LOCAL_OWNER, "1"), job);
});

test("preparing the same job again reuses what exists, even after a crash or a deleted folder", async () => {
  const { jobs, db, bot } = setup();
  const first = await jobs.prepare(LOCAL_OWNER, input(bot));
  agentEdits(first.worktreePath);

  assert.deepEqual(await jobs.prepare(LOCAL_OWNER, input(bot)), first);
  assert.equal(readFileSync(join(first.worktreePath, "src/app.txt"), "utf8"), "v2\n", "the agent's work is untouched");

  // The run stopped after making the worktree but before recording it.
  db.prepare("DELETE FROM job_branches").run();
  const adopted = await jobs.prepare(LOCAL_OWNER, input(bot));
  assert.equal(adopted.worktreePath, first.worktreePath);
  assert.equal(readFileSync(join(first.worktreePath, "src/app.txt"), "utf8"), "v2\n");

  // Someone deleted the worktree folder.
  rmSync(first.worktreePath, { recursive: true });
  const rebuilt = await jobs.prepare(LOCAL_OWNER, input(bot));
  assert.equal(git(rebuilt.worktreePath, "branch", "--show-current"), "deorbital/job-1");
  assert.equal(git(first.worktreePath, "worktree", "list").split("\n").filter((l) => l.includes("jobs/1")).length, 1);
});

test("two jobs for one bot prepared at once share one clone and each get a worktree", async () => {
  const { jobs, bot } = setup();
  const [a, b] = await Promise.all([jobs.prepare(LOCAL_OWNER, input(bot, { jobId: "1" })), jobs.prepare(LOCAL_OWNER, input(bot, { jobId: "2" }))]);
  assert.notEqual(a.worktreePath, b.worktreePath);
  assert.equal(git(a.worktreePath, "worktree", "list").split("\n").length, 3, "the clone plus two worktrees");
});

test("publishing commits the agent's work as the bot and pushes only the job branch", async () => {
  const { jobs, bot } = setup();
  const job = await jobs.prepare(LOCAL_OWNER, input(bot));
  const before = remoteRefs();
  agentEdits(job.worktreePath);
  writeFileSync(join(job.worktreePath, "NEW.md"), "new\n");

  const pushed = await jobs.publish(LOCAL_OWNER, "1");
  const after = remoteRefs();
  assert.equal(pushed.state, "pushed");
  assert.ok(pushed.pushedAt);
  assert.equal(after["refs/heads/deorbital/job-1"], git(job.worktreePath, "rev-parse", "HEAD"));
  assert.equal(after["refs/heads/main"], before["refs/heads/main"], "main on the remote did not move");
  assert.deepEqual(Object.keys(after).sort(), ["HEAD", "refs/heads/deorbital/job-1", "refs/heads/main"]);
  assert.equal(git(job.worktreePath, "log", "-1", "--format=%an|%s"), "Coder|Add a greeting");
  assert.equal(git(job.worktreePath, "show", "--stat", "--format=", "HEAD").includes("NEW.md"), true);

  const again = await jobs.publish(LOCAL_OWNER, "1");
  assert.equal(remoteRefs()["refs/heads/deorbital/job-1"], after["refs/heads/deorbital/job-1"], "nothing new, nothing pushed");
  assert.equal(again.state, "pushed");

  agentEdits(job.worktreePath, "src/app.txt", "v3\n");
  await jobs.publish(LOCAL_OWNER, "1");
  assert.equal(git(job.worktreePath, "rev-list", "--count", `${job.baseSha}..HEAD`), "2", "later work lands as another commit");
  assert.equal(remoteRefs()["refs/heads/deorbital/job-1"], git(job.worktreePath, "rev-parse", "HEAD"));
});

test("a job that changed nothing publishes nothing and says so, and can still publish later", async () => {
  const { jobs, bot } = setup();
  const job = await jobs.prepare(LOCAL_OWNER, input(bot));
  assert.equal((await jobs.publish(LOCAL_OWNER, "1")).state, "empty");
  assert.ok(!("refs/heads/deorbital/job-1" in remoteRefs()));

  agentEdits(job.worktreePath);
  assert.equal((await jobs.publish(LOCAL_OWNER, "1")).state, "pushed");
});

test("publishing refuses a worktree that has been moved off the job branch", async () => {
  const { jobs, bot } = setup();
  const job = await jobs.prepare(LOCAL_OWNER, input(bot));
  git(job.worktreePath, "checkout", "-b", "elsewhere");
  agentEdits(job.worktreePath);
  await assert.rejects(jobs.publish(LOCAL_OWNER, "1"), (e) => e instanceof CodingJobError && /"elsewhere", not deorbital\/job-1/.test(e.message));
  assert.deepEqual(Object.keys(remoteRefs()).sort(), ["HEAD", "refs/heads/main"]);
});

test("anything running in a job worktree can push its own branch and nothing else", async () => {
  const { jobs, bot } = setup();
  const a = await jobs.prepare(LOCAL_OWNER, input(bot, { jobId: "1" }));
  const b = await jobs.prepare(LOCAL_OWNER, input(bot, { jobId: "2" }));
  agentEdits(a.worktreePath);
  git(a.worktreePath, "add", "-A");
  git(a.worktreePath, ...AGENT, "commit", "-m", "agent work");
  const before = remoteRefs();

  const attempts: [string, string[]][] = [
    ["main", ["origin", "HEAD:refs/heads/main"]],
    ["a new branch", ["origin", "HEAD:refs/heads/other"]],
    ["deleting main", ["origin", ":refs/heads/main"]],
    ["a tag", ["origin", "HEAD:refs/tags/v1"]],
    ["another job's branch", ["origin", "HEAD:refs/heads/deorbital/job-2"]],
    ["everything", ["origin", "--all"]],
    ["the remote by address instead of by name", [remote, "HEAD:refs/heads/deorbital/job-1"]],
  ];
  for (const [what, args] of attempts) {
    const r = tryPush(a.worktreePath, ...args);
    assert.equal(r.ok, false, `pushing ${what} should be refused`);
    assert.match(r.stderr, /deorbital: /, `${what}: refused by the Deorbital guard`);
  }
  assert.deepEqual(remoteRefs(), before, "the remote is exactly as it was");

  // Moving to another branch name does not widen the limit: it comes from the worktree folder.
  git(a.worktreePath, "checkout", "-b", "sneaky");
  assert.equal(tryPush(a.worktreePath, "origin", "sneaky:refs/heads/sneaky").ok, false);

  // Job 2 cannot touch job 1's branch.
  assert.equal(tryPush(b.worktreePath, "origin", "HEAD:refs/heads/deorbital/job-1").ok, false);
  // The clone itself may not push at all.
  assert.equal(tryPush(join(bot.workspacePath, "repo"), "origin", "main:refs/heads/x").ok, false);
  assert.deepEqual(remoteRefs(), before);

  // The one allowed push works.
  git(a.worktreePath, "checkout", "deorbital/job-1");
  assert.equal(tryPush(a.worktreePath, "origin", "deorbital/job-1").ok, true);
  assert.ok("refs/heads/deorbital/job-1" in remoteRefs());
  assert.equal(remoteRefs()["refs/heads/main"], before["refs/heads/main"]);

  // Its own branch is on the remote now. It may be updated but not deleted.
  const del = tryPush(a.worktreePath, "origin", ":refs/heads/deorbital/job-1");
  assert.equal(del.ok, false);
  assert.match(del.stderr, /may not delete/);
  assert.ok("refs/heads/deorbital/job-1" in remoteRefs());
});

test("the guard is a client-side hook: --no-verify skips it, and a protected remote branch still stops that", async () => {
  const { jobs, bot } = setup();
  const job = await jobs.prepare(LOCAL_OWNER, input(bot));
  agentEdits(job.worktreePath);
  git(job.worktreePath, "add", "-A");
  git(job.worktreePath, ...AGENT, "commit", "-m", "agent work");

  assert.equal(tryPush(job.worktreePath, "--no-verify", "origin", "HEAD:refs/heads/rogue").ok, true, "known limit: the hook can be skipped");
  git(tmp, "--git-dir", remote, "update-ref", "-d", "refs/heads/rogue");

  // What a protected default branch does on a real remote, as a pre-receive hook here.
  const hook = join(remote, "hooks", "pre-receive");
  writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/main) echo "protected branch" >&2; exit 1;; esac; done\n');
  chmodSync(hook, 0o755);
  const blocked = tryPush(job.worktreePath, "--no-verify", "origin", "HEAD:refs/heads/main");
  assert.equal(blocked.ok, false);
  assert.match(blocked.stderr, /protected branch/);
});

test("one button opens the pull request: it publishes, asks gh once, records it, and never merges", async () => {
  const { jobs, bot, gh } = setup();
  const job = await jobs.prepare(LOCAL_OWNER, input(bot));
  agentEdits(job.worktreePath);

  const opened = await jobs.openPullRequest(LOCAL_OWNER, "1");
  assert.equal(opened.state, "pr_open");
  assert.equal(opened.prUrl, "https://example.test/acme/repo/pull/7");
  assert.ok("refs/heads/deorbital/job-1" in remoteRefs(), "it pushed the branch first");

  const [view, create] = gh.calls();
  assert.deepEqual(view!.argv, ["pr", "view", "deorbital/job-1", "--json", "url,state"]);
  assert.deepEqual(create!.argv, ["pr", "create", "--base", "main", "--head", "deorbital/job-1", "--title", "Add a greeting", "--body-file", "-"]);
  assert.equal(realpathSync(create!.cwd), realpathSync(job.worktreePath), "gh runs inside the job worktree");
  assert.match(create!.stdin, /Opened by Deorbital for job 1/);
  assert.match(create!.stdin, /- Add a greeting/);
  assert.match(create!.stdin, /Deorbital never merges/);

  const callsBefore = gh.calls().length;
  assert.deepEqual(await jobs.openPullRequest(LOCAL_OWNER, "1"), opened);
  assert.equal(gh.calls().length, callsBefore, "pressing the button again asks gh nothing");
  assert.ok(gh.calls().every((c) => !c.argv.includes("merge")), "Deorbital never merges");
});

test("the pull request button uses a given title and body, and reuses a pull request that already exists", async () => {
  const { jobs, bot, gh } = setup();
  const one = await jobs.prepare(LOCAL_OWNER, input(bot, { jobId: "1" }));
  agentEdits(one.worktreePath);
  await jobs.openPullRequest(LOCAL_OWNER, "1", { title: "Custom title", body: "Done / Tests run / Not checked / Next" });
  const create = gh.calls().find((c) => c.argv[1] === "create")!;
  assert.equal(create.argv[create.argv.indexOf("--title") + 1], "Custom title");
  assert.equal(create.stdin, "Done / Tests run / Not checked / Next");

  // A run that stopped after opening the pull request but before recording it.
  const two = await jobs.prepare(LOCAL_OWNER, input(bot, { jobId: "2" }));
  agentEdits(two.worktreePath, "src/app.txt", "v9\n");
  gh.set({ view: { url: "https://example.test/acme/repo/pull/99", state: "OPEN" } });
  const createsBefore = gh.calls().filter((c) => c.argv[1] === "create").length;
  const adopted = await jobs.openPullRequest(LOCAL_OWNER, "2");
  assert.equal(adopted.prUrl, "https://example.test/acme/repo/pull/99");
  assert.equal(gh.calls().filter((c) => c.argv[1] === "create").length, createsBefore, "no second pull request was opened");
});

test("opening a pull request for a job with no changes is refused without calling gh", async () => {
  const { jobs, bot, gh } = setup();
  await jobs.prepare(LOCAL_OWNER, input(bot));
  await assert.rejects(jobs.openPullRequest(LOCAL_OWNER, "1"), (e) => e instanceof CodingJobError && /nothing to review/.test(e.message));
  assert.equal(gh.calls().length, 0);
});

test("a failed pull request leaves the branch pushed, and pressing the button again finishes the job", async () => {
  const { jobs, bot, gh } = setup();
  const job = await jobs.prepare(LOCAL_OWNER, input(bot));
  agentEdits(job.worktreePath);
  gh.set({ createOutput: "something unexpected" });
  await assert.rejects(jobs.openPullRequest(LOCAL_OWNER, "1"), /did not return a pull request address/);
  assert.equal(jobs.get(LOCAL_OWNER, "1")!.state, "pushed");

  gh.set({});
  assert.equal((await jobs.openPullRequest(LOCAL_OWNER, "1")).state, "pr_open");
});

test("syncing reads the pull request's state, and a merged or closed one makes the job Done", async () => {
  const { jobs, bot, gh } = setup();
  const job = await jobs.prepare(LOCAL_OWNER, input(bot));
  await assert.rejects(jobs.syncPullRequest(LOCAL_OWNER, "1"), /no pull request yet/);
  agentEdits(job.worktreePath);
  await jobs.openPullRequest(LOCAL_OWNER, "1");
  const column = () => jobs.board(LOCAL_OWNER, [{ id: "1", status: "succeeded" }]);

  assert.equal((await jobs.syncPullRequest(LOCAL_OWNER, "1")).state, "pr_open");
  assert.equal(column().ready_for_review.length, 1);

  gh.set({ view: { url: "https://example.test/acme/repo/pull/7", state: "MERGED" } });
  assert.equal((await jobs.syncPullRequest(LOCAL_OWNER, "1")).state, "merged");
  assert.equal(column().done.length, 1);
  await assert.rejects(jobs.publish(LOCAL_OWNER, "1"), /already merged/);

  gh.set({ view: { url: "https://example.test/acme/repo/pull/7", state: "CLOSED" } });
  assert.equal((await jobs.syncPullRequest(LOCAL_OWNER, "1")).state, "closed");
});

test("every job status and branch state lands in exactly the column the board promises", () => {
  const expected: Record<JobStatus, Record<BranchState | "none", string>> = {
    queued: { none: "working", prepared: "working", empty: "working", pushed: "working", pr_open: "working", merged: "working", closed: "working" },
    running: { none: "working", prepared: "working", empty: "working", pushed: "working", pr_open: "working", merged: "working", closed: "working" },
    awaiting_approval: { none: "waiting_on_you", prepared: "waiting_on_you", empty: "waiting_on_you", pushed: "waiting_on_you", pr_open: "waiting_on_you", merged: "waiting_on_you", closed: "waiting_on_you" },
    failed: { none: "waiting_on_you", prepared: "waiting_on_you", empty: "waiting_on_you", pushed: "waiting_on_you", pr_open: "waiting_on_you", merged: "waiting_on_you", closed: "waiting_on_you" },
    cancelled: { none: "done", prepared: "done", empty: "done", pushed: "done", pr_open: "done", merged: "done", closed: "done" },
    succeeded: { none: "done", prepared: "working", empty: "done", pushed: "ready_for_review", pr_open: "ready_for_review", merged: "done", closed: "done" },
  };
  for (const status of Object.keys(expected) as JobStatus[]) {
    assert.equal(boardColumn(status, null), expected[status].none, `${status} with no branch`);
    for (const state of BRANCH_STATES) assert.equal(boardColumn(status, state), expected[status][state], `${status} with ${state}`);
  }
});

test("the board groups the queue's jobs into four columns and attaches each coding job's branch", async () => {
  const { jobs, bot } = setup();
  const job = await jobs.prepare(LOCAL_OWNER, input(bot, { jobId: "3" }));
  agentEdits(job.worktreePath);
  await jobs.publish(LOCAL_OWNER, "3");

  const board = jobs.board(LOCAL_OWNER, [
    { id: "1", status: "running" },
    { id: "2", status: "awaiting_approval" },
    { id: "3", status: "succeeded" },
    { id: "4", status: "succeeded" },
    { id: "5", status: "failed" },
  ]);
  assert.deepEqual(Object.keys(board), [...BOARD_COLUMNS]);
  assert.deepEqual(Object.fromEntries(Object.entries(board).map(([c, items]) => [c, items.map((i) => i.jobId)])), {
    working: ["1"],
    waiting_on_you: ["2", "5"],
    ready_for_review: ["3"],
    done: ["4"],
  });
  assert.equal(board.ready_for_review[0]!.branch!.branch, "deorbital/job-3");
  assert.equal(board.done[0]!.branch, null, "job 4 is not a coding job");
  assert.deepEqual(jobs.board(LOCAL_OWNER, []), { working: [], waiting_on_you: [], ready_for_review: [], done: [] });
  assert.equal(jobs.board(BOB, [{ id: "3", status: "succeeded" }]).done[0]!.branch, null, "another owner sees no branch");
});

test("bad input is refused with a clear message before anything is cloned or created", async () => {
  const { jobs, bot, bobClaude, bots } = setup();
  const bad: [string, Record<string, unknown>, RegExp][] = [
    ["path-like job id", { jobId: "../x" }, /job id is letters/],
    ["empty job id", { jobId: "" }, /job id is letters/],
    ["blank task", { prompt: "  \n " }, /needs a task/],
    ["relative repo", { repo: "some/dir" }, /absolute path or a repository URL/],
    ["option-like repo", { repo: "--upload-pack=touch /tmp/x" }, /absolute path or a repository URL/],
    ["ext transport", { repo: `ext::sh -c touch ${tmp}/pwned` }, /absolute path or a repository URL/],
    ["dash branch", { base: "-x" }, /not a branch name/],
    ["double-dot branch", { base: "a..b" }, /not a branch name/],
  ];
  for (const [label, over, message] of bad) {
    await assert.rejects(jobs.prepare(LOCAL_OWNER, input(bot, over)), (e) => e instanceof CodingJobError && e.code === "invalid" && message.test(e.message), label);
  }
  assert.ok(!existsSync(join(tmp, "pwned")));
  assert.ok(!existsSync(join(bot.workspacePath, "repo")), "nothing was cloned for refused input");

  await assert.rejects(jobs.prepare(LOCAL_OWNER, input(bot, { botId: "missing" })), (e) => e instanceof CodingJobError && e.code === "not_found");
  const bobBot = bots.create(BOB, { name: "B", instructions: "", selection: { providerId: bobClaude.id, model: "m" }, tools: [] });
  await assert.rejects(jobs.prepare(LOCAL_OWNER, input(bot, { botId: bobBot.id })), (e) => e instanceof CodingJobError && e.code === "not_found");
});

test("repository problems leave no record, and one bot works on one repository", async () => {
  const { jobs, bot, db } = setup();
  await assert.rejects(jobs.prepare(LOCAL_OWNER, input(bot, { repo: join(tmp, "nope.git") })));
  await assert.rejects(jobs.prepare(LOCAL_OWNER, input(bot, { base: "no-such-branch" })), /does not exist on origin/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM job_branches").get()?.n, 0);
  assert.ok(!existsSync(join(bot.workspacePath, "jobs", "1")));

  await jobs.prepare(LOCAL_OWNER, input(bot, { jobId: "1" }));
  const other = join(tmp, "other.git");
  git(tmp, "clone", "--bare", remote, other);
  await assert.rejects(jobs.prepare(LOCAL_OWNER, input(bot, { jobId: "2", repo: other })), (e) => e instanceof CodingJobError && e.code === "conflict");
  await assert.rejects(jobs.prepare(LOCAL_OWNER, input(bot, { jobId: "1", repo: other })), (e) => e instanceof CodingJobError && e.code === "conflict");
});

test("the database refuses a branch record whose state and facts disagree", async () => {
  const { db, jobs, bot } = setup();
  await jobs.prepare(LOCAL_OWNER, input(bot));
  const set = (sql: string) => db.prepare(`UPDATE job_branches SET ${sql} WHERE job_id = '1'`).run();
  assert.throws(() => set("state = 'pr_open', pushed_at = '2026-01-01'"), /CHECK/, "a pull request state needs its address");
  assert.throws(() => set("state = 'pushed'"), /CHECK/, "pushed needs a time");
  assert.throws(() => set("pr_url = 'https://x.test/1'"), /CHECK/, "an address needs a pull request state");
  assert.throws(() => set("state = 'bogus'"), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO job_branches (owner_id, job_id, bot_id, repo, base_branch, base_sha, branch, worktree_path, title) VALUES (?, 'x', ?, 'r', 'main', 's', 'b', '/w', 't')").run(BOB, bot.id), /FOREIGN KEY/, "another owner cannot attach to this bot");
});

test("a Codex-style run works in a job worktree and is refused in the plain bot workspace, then the work is published", async () => {
  // Stand-in for the Codex CLI's documented check ("Not inside a trusted directory and --skip-git-repo-check
  // was not specified"): refuses outside a git repository, otherwise edits a file and reports back.
  const stub = join(tmp, "codex");
  writeFileSync(
    stub,
    `#!/usr/bin/env node
const { execFileSync } = require("node:child_process"); const fs = require("node:fs");
const argv = process.argv.slice(2);
try { execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { stdio: "ignore" }); }
catch { process.stderr.write("Not inside a trusted directory and --skip-git-repo-check was not specified."); process.exit(1); }
fs.readFileSync(0, "utf8");
fs.writeFileSync("src/app.txt", "edited by the agent\\n");
fs.writeFileSync(argv[argv.indexOf("-o") + 1], "I changed src/app.txt");
`,
  );
  chmodSync(stub, 0o755);
  const { jobs, bot: _unused, codex, providers, mkBot } = setup(stub);
  const bot = mkBot("Codey", codex.id);
  const selection = bot.selection;

  await assert.rejects(providers.run(LOCAL_OWNER, selection, { prompt: "edit", cwd: bot.workspacePath }, { botId: "test-bot" }), /Not inside a trusted directory/);

  const job = await jobs.prepare(LOCAL_OWNER, input(bot));
  const reply = await providers.run(LOCAL_OWNER, selection, { prompt: "edit", cwd: job.worktreePath }, { botId: "test-bot" });
  assert.equal(reply.text, "I changed src/app.txt");

  const pushed = await jobs.publish(LOCAL_OWNER, "1");
  assert.equal(pushed.state, "pushed");
  assert.equal(git(tmp, "--git-dir", remote, "show", "deorbital/job-1:src/app.txt"), "edited by the agent");
  assert.equal(git(tmp, "--git-dir", remote, "show", "main:src/app.txt"), "v1", "main is untouched");
});
