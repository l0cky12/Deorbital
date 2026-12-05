import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { startUpdate, UpdateRefused } from "../src/updates/apply.ts";
import { exec, type Exec } from "../src/updates/exec.ts";
import { writeJournal } from "../src/updates/journal.ts";
import { dataDirOf, git, tools, update, world } from "./fixtures/update-world.ts";

// The git and npm steps of the one-click update (#133, #403), run against real git repositories in a temp folder. Nothing here
// reaches GitHub or the checkout the tests run from: "origin" is a bare repository next to the app clone.

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-apply-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const head = (app: string) => git(app, "rev-parse", "HEAD");
const marker = (app: string) => readFileSync(join(app, "node_modules", "marker"), "utf8");
const leftovers = (app: string) => readdirSync(app).filter((d) => d.startsWith("node_modules.update-new-"));

/** Why an update did not happen: the refusal that stopped it before any step, or the reason the step that failed gave. */
async function failure(app: string, tag: string, run: Exec): Promise<{ message: string; failedStep: string | null }> {
  try {
    const { journal, restarts } = await update(app, tag, run);
    assert.equal(journal.outcome, "failed", "the update was expected to fail");
    assert.equal(restarts, 0, "a failed update never restarts");
    return { message: journal.message!, failedStep: journal.failedStep };
  } catch (err) {
    assert.ok(err instanceof UpdateRefused, `expected UpdateRefused, got ${String(err)}`);
    return { message: err.message, failedStep: null };
  }
}
const refusal = async (app: string, tag: string, run: Exec) => (await failure(app, tag, run)).message;

test("a clean checkout fast-forwards to the release tag, installs, checks, asks for a restart and keeps the old node_modules aside", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const before = head(app);
  const { run, calls } = tools();
  const { journal, restarts } = await update(app, "v0.2.0", run);
  assert.equal(journal.from, before);
  assert.equal(journal.to, git(app, "rev-parse", "v0.2.0^{commit}"));
  assert.equal(head(app), journal.to);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.2.0");
  assert.deepEqual(calls, ["npm ci --ignore-scripts in node_modules.update", "npm run typecheck"]);
  assert.equal(marker(app), "new");
  assert.equal(readFileSync(join(app, "node_modules.update-old", "marker"), "utf8"), "old", "the old node_modules waits until the new version has answered");
  assert.deepEqual(leftovers(app), []);
  assert.equal(restarts, 1);
  assert.equal(journal.outcome, "restarting");
  assert.deepEqual(
    journal.steps.map((s) => [s.id, s.state]),
    [["record", "done"], ["fetch", "done"], ["install", "done"], ["switch", "done"], ["typecheck", "done"], ["desktop", "skipped"], ["backup", "done"], ["restart", "done"], ["confirm", "pending"]],
  );
  assert.equal(journal.fromVersion, "0.1.0");
  assert.equal(journal.toVersion, "0.2.0");
  assert.equal(journal.dbSnapshot, "/data/backups/app-before-update.db");
});

test("the database is backed up before the restart, and an update that cannot back it up stops and is rolled back", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const before = head(app);
  const order: string[] = [];
  const first = await update(app, "v0.2.0", tools().run, { snapshotDb: async () => (order.push("snapshot"), "/snap.db"), restart: () => void order.push("restart") });
  assert.deepEqual(order, ["snapshot", "restart"]);
  assert.equal(first.journal.dbSnapshot, "/snap.db");

  const { app: app2, release: release2 } = world(mkdtempSync(join(tmp, "b-")));
  release2("0.2.0");
  const before2 = head(app2);
  const failed = await update(app2, "v0.2.0", tools().run, { snapshotDb: async () => Promise.reject(new Error("disk is full")) });
  assert.equal(failed.journal.failedStep, "backup");
  assert.match(failed.journal.message!, /could not back up the database before restarting: disk is full/);
  assert.equal(failed.restarts, 0);
  assert.equal(head(app2), before2);
  assert.equal(marker(app2), "old");
  assert.notEqual(before, "");
});

test("the side folder is gone before the restart is asked for, and a stale one from a killed run is swept", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  mkdirSync(join(app, "node_modules.update-new-STALE"));
  let atRestart: string[] = ["not called"];
  await update(app, "v0.2.0", tools().run, { restart: () => void (atRestart = leftovers(app)) });
  assert.deepEqual(atRestart, [], "the restart ends the process, so nothing after it would run");
});

test("it stops at a commit the release did not tag, even when main has moved on", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  release("0.3.0");
  const { journal } = await update(app, "v0.2.0", tools().run);
  assert.equal(head(app), journal.to);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.2.0");
});

test("a checkout with a tracked change is refused and nothing is fetched, merged or installed", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  writeFileSync(join(app, "VERSION"), "edited by hand");
  const before = head(app);
  const { run, calls } = tools();
  assert.match(await refusal(app, "v0.2.0", run), /changes that are not committed/);
  assert.equal(head(app), before);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "edited by hand");
  assert.equal(git(app, "tag", "--list", "v0.2.0"), "", "a refused update fetches nothing");
  assert.deepEqual(calls, []);
  assert.equal(marker(app), "old");
  assert.equal(existsSync(dataDirOf(app)), false, "a refusal leaves no journal");
});

test("a checkout that has its own commits is not a fast-forward and is left alone", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  writeFileSync(join(app, "local.txt"), "mine");
  git(app, "add", ".");
  git(app, "commit", "-m", "local work");
  const before = head(app);
  const { run, calls } = tools();
  const failed = await failure(app, "v0.2.0", run);
  assert.match(failed.message, /not a fast-forward/);
  assert.equal(failed.failedStep, "fetch");
  assert.equal(head(app), before);
  assert.deepEqual(calls, []);
});

test("a failed npm ci changes nothing in the checkout, says why, and names the step", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const before = head(app);
  const { run, calls } = tools({ npm: "fails" });
  const failed = await failure(app, "v0.2.0", run);
  assert.equal(failed.message, "npm ci failed: npm error a second line");
  assert.equal(failed.failedStep, "install");
  assert.deepEqual(calls, ["npm ci --ignore-scripts in node_modules.update"]);
  assert.equal(head(app), before, "the checkout never moved");
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
  assert.equal(marker(app), "old", "the node_modules that is running was never touched");
  assert.deepEqual(readdirSync(app).filter((d) => d.startsWith("node_modules.update-")), []);
  assert.equal(git(app, "status", "--porcelain", "--untracked-files=no"), "");
});

test("a tag origin does not have fails the fetch step with the error and the tree is unchanged", async () => {
  const { app } = world(tmp);
  const before = head(app);
  const { run, calls } = tools();
  const failed = await failure(app, "v9.9.9", run);
  assert.match(failed.message, /could not fetch v9\.9\.9 from origin/);
  assert.equal(failed.failedStep, "fetch");
  assert.equal(head(app), before);
  assert.deepEqual(calls, []);
});

test("a tag whose package.json names another version is refused", async () => {
  const { app, release } = world(tmp);
  release("0.2.0", "0.1.5");
  const before = head(app);
  assert.match(await refusal(app, "v0.2.0", tools().run), /does not carry version 0\.2\.0/);
  assert.equal(head(app), before);
});

test("a tag on a commit that origin's main does not contain is refused", async () => {
  const { app, seed, release } = world(tmp);
  release("0.2.0");
  git(seed, "checkout", "-b", "side");
  writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "deorbital", version: "0.3.0" }));
  git(seed, "commit", "-am", "off main");
  git(seed, "tag", "v0.3.0");
  git(seed, "push", "origin", "side", "v0.3.0");
  const before = head(app);
  assert.match(await refusal(app, "v0.3.0", tools().run), /not part of origin's main branch/);
  assert.equal(head(app), before);
});

test("a checkout on another branch and a subfolder of a repository are each refused", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const { run, calls } = tools();
  git(app, "checkout", "-b", "feature");
  assert.match(await refusal(app, "v0.2.0", run), /not on the main branch/);
  git(app, "checkout", "main");
  mkdirSync(join(app, "sub"));
  assert.match(await refusal(join(app, "sub"), "v0.2.0", run), /not a git checkout of its own/);
  assert.deepEqual(calls, []);
});

test("a tag that is not a plain release number never reaches git", async () => {
  const { app } = world(tmp);
  const seen: string[] = [];
  const run: Exec = async (file) => (seen.push(file), { code: 0, stdout: "", stderr: "" });
  for (const tag of ["--upload-pack=touch /tmp/x", "v1.2", "main", "v1.2.3-beta", ""]) {
    assert.match(await refusal(app, tag, run), /is not a release tag/);
  }
  assert.deepEqual(seen, []);
});

test("a release that starts tracking a file the checkout ignores does not overwrite it", async () => {
  const { app, seed, release } = world(tmp);
  writeFileSync(join(seed, ".gitignore"), "local.json\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "ignore local.json");
  git(seed, "push", "origin", "main");
  git(app, "pull", "--ff-only");
  writeFileSync(join(app, "local.json"), "this server's own settings");
  writeFileSync(join(seed, "local.json"), "from the release");
  git(seed, "add", "-f", "local.json");
  git(seed, "commit", "-m", "track local.json");
  release("0.2.0");
  const before = head(app);
  const failed = await failure(app, "v0.2.0", tools().run);
  assert.match(failed.message, /could not fast-forward/);
  assert.equal(failed.failedStep, "switch");
  assert.equal(head(app), before);
  assert.equal(readFileSync(join(app, "local.json"), "utf8"), "this server's own settings");
  assert.equal(marker(app), "old");
});

test("a commit made while npm ci runs is not rolled over: the update stops and keeps it", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const during = () => {
    writeFileSync(join(app, "hotfix.txt"), "made by hand");
    git(app, "add", ".");
    git(app, "commit", "-m", "hotfix");
  };
  assert.match(await refusal(app, "v0.2.0", tools({ during }).run), /changed while the update was installing/);
  assert.equal(readFileSync(join(app, "hotfix.txt"), "utf8"), "made by hand");
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
  assert.equal(marker(app), "old");
});

test("if the new node_modules cannot be put in place, main goes back and the old node_modules stays", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const before = head(app);
  const afterMerge = (stage: string) => rmSync(join(stage, "node_modules"), { recursive: true });
  const failed = await failure(app, "v0.2.0", tools({ afterMerge }).run);
  assert.match(failed.message, /could not be put in place/);
  assert.equal(failed.failedStep, "switch");
  assert.equal(head(app), before);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
  assert.equal(marker(app), "old");
  assert.deepEqual(readdirSync(app).filter((d) => d.startsWith("node_modules.update-")), []);
});

test("a commit an operator adds on main after the last check is kept, not rewound", async () => {
  const { app, seed, release } = world(tmp);
  release("0.2.0");
  release("0.3.0");
  const beforeMerge = () => git(app, "pull", "--ff-only", "origin", "main");
  const reason = await refusal(app, "v0.2.0", tools({ beforeMerge }).run);
  assert.match(reason, /was not rewound/);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.3.0", "the operator's newer commit is still there");
  assert.equal(head(app), git(seed, "rev-parse", "HEAD"));
});

test("a branch switched while npm ci runs stops the update", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const during = () => git(app, "checkout", "-q", "-b", "feature");
  assert.match(await refusal(app, "v0.2.0", tools({ during }).run), /changed while the update was installing/);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
});

test("a release with workspaces is refused before anything is installed", async () => {
  const { app, seed } = world(tmp);
  writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "deorbital", version: "0.2.0", workspaces: ["packages/*"] }));
  git(seed, "commit", "-am", "workspaces");
  git(seed, "tag", "v0.2.0");
  git(seed, "push", "origin", "main", "v0.2.0");
  const { run, calls } = tools();
  assert.match(await refusal(app, "v0.2.0", run), /uses npm workspaces/);
  assert.deepEqual(calls, []);
});

test("the tag's .npmrc goes into the side folder, and a real offline npm ci with no dependencies still gives a node_modules", async () => {
  const { app, seed } = world(tmp);
  writeFileSync(join(seed, ".npmrc"), "engine-strict=true\n");
  writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "deorbital", version: "0.2.0" }));
  writeFileSync(join(seed, "package-lock.json"), JSON.stringify({ name: "deorbital", version: "0.2.0", lockfileVersion: 3, packages: { "": { name: "deorbital", version: "0.2.0" } } }));
  git(seed, "add", ".");
  git(seed, "commit", "-m", "release 0.2.0");
  git(seed, "tag", "v0.2.0");
  git(seed, "push", "origin", "main", "v0.2.0");
  let npmrc = "";
  const run: Exec = (file, args, options) => {
    if (file === "npm" && args[0] === "run") return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    if (file === "npm") npmrc = readFileSync(join(options.cwd, ".npmrc"), "utf8");
    return exec(file, file === "npm" ? [...args, "--offline"] : args, options);
  };
  const { journal } = await update(app, "v0.2.0", run);
  assert.equal(journal.outcome, "restarting");
  assert.equal(npmrc, "engine-strict=true\n");
  assert.equal(head(app), git(app, "rev-parse", "v0.2.0^{commit}"));
  assert.equal(existsSync(join(app, "node_modules")), true);
  assert.equal(existsSync(join(app, "node_modules", "marker")), false, "the old node_modules was replaced");
});

test("npm ci installs dev dependencies whatever NODE_ENV says, since the typecheck needs TypeScript", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const seen: string[][] = [];
  const base = tools().run;
  const run: Exec = (file, args, options) => (file === "npm" && args[0] === "ci" && seen.push(args), base(file, args, options));
  await update(app, "v0.2.0", run);
  assert.ok(seen[0]!.includes("--include=dev"));
});

test("a node_modules.update-old left by a finished update is cleared, then holds the next update's old copy", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const first = await update(app, "v0.2.0", tools().run);
  writeJournal(dataDirOf(app), { ...first.journal, outcome: "succeeded" });
  assert.equal(marker(app), "new");
  release("0.3.0");
  await update(app, "v0.3.0", tools({}).run);
  assert.equal(readFileSync(join(app, "node_modules.update-old", "marker"), "utf8"), "new", "the copy from the first update is gone, and this one's is there");
});

test("a node_modules.update-old from an update that did not finish is not deleted, and nothing changes", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  mkdirSync(join(app, "node_modules.update-old"));
  writeFileSync(join(app, "node_modules.update-old", "marker"), "the old dependencies");
  const before = head(app);
  assert.match(await refusal(app, "v0.2.0", tools().run), /holds the dependencies of an update that did not finish/);
  assert.equal(readFileSync(join(app, "node_modules.update-old", "marker"), "utf8"), "the old dependencies");
  assert.equal(head(app), before);
});

test("a node_modules.update-old that is the only copy is not deleted, and nothing changes", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  rmSync(join(app, "node_modules"), { recursive: true });
  mkdirSync(join(app, "node_modules.update-old"));
  const before = head(app);
  assert.match(await refusal(app, "v0.2.0", tools().run), /rename it back to node_modules/);
  assert.equal(head(app), before);
  assert.equal(existsSync(join(app, "node_modules.update-old")), true);
});

test("an update is refused while an earlier one waits for its restart, and starts again once that one has failed", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const first = await update(app, "v0.2.0", tools().run);
  assert.equal(first.journal.outcome, "restarting");
  release("0.3.0");
  assert.match(await refusal(app, "v0.3.0", tools().run), /earlier update is still waiting/);
  assert.equal(head(app), first.journal.to, "the refused update changed nothing");
});

test("startUpdate answers before the steps are over, with the journal already written", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const before = head(app);
  let release_!: () => void;
  const gate = new Promise<void>((r) => (release_ = r));
  const base = tools().run;
  const run: Exec = async (file, args, options) => (file === "npm" && args[0] === "ci" && (await gate), base(file, args, options));
  const started = await startUpdate({ root: app, dataDir: dataDirOf(app), tag: "v0.2.0", fromVersion: "0.1.0", restart: () => {}, snapshotDb: async () => "/snap.db", run, desktopInstalled: () => false });
  const journal = JSON.parse(readFileSync(join(dataDirOf(app), "update-journal.json"), "utf8"));
  assert.equal(journal.outcome, "running");
  assert.equal(head(app), before, "nothing has moved yet");
  release_();
  await started.finished;
  assert.equal(JSON.parse(readFileSync(join(dataDirOf(app), "update-journal.json"), "utf8")).outcome, "restarting");
});
