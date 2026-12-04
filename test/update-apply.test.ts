import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { applyUpdate, exec, UpdateRefused, type Exec } from "../src/updates/apply.ts";

// The git and npm steps of the one-click update (#133), run against real git repositories in a temp folder. Nothing here
// reaches GitHub or the checkout the tests run from: "origin" is a bare repository next to the app clone.

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-apply-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** An origin with release 0.1.0 tagged, a seed clone to publish more releases from, and the app clone that runs 0.1.0. */
function world() {
  const origin = join(tmp, "origin.git");
  const seed = join(tmp, "seed");
  const app = join(tmp, "app");
  mkdirSync(origin);
  git(origin, "init", "--bare", "-b", "main");
  git(tmp, "clone", origin, seed);
  git(seed, "checkout", "-b", "main");
  const release = (version: string, packageVersion = version) => {
    writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "deorbital", version: packageVersion }));
    writeFileSync(join(seed, "package-lock.json"), JSON.stringify({ name: "deorbital", version: packageVersion, lockfileVersion: 3, packages: {} }));
    writeFileSync(join(seed, "VERSION"), version);
    git(seed, "add", ".");
    git(seed, "commit", "-m", `release ${version}`);
    git(seed, "tag", `v${version}`);
    git(seed, "push", "origin", "main", `v${version}`);
  };
  release("0.1.0");
  git(tmp, "clone", origin, app);
  mkdirSync(join(app, "node_modules"));
  writeFileSync(join(app, "node_modules", "marker"), "old");
  return { origin, seed, app, release };
}

/**
 * Real git, and an npm that is a stub: it records where it ran and either installs a "new" marker or fails after writing a partial
 * one. `during` runs while npm is "installing"; `beforeMerge` and `afterMerge` run around git's merge.
 */
function tools(npm: "installs" | "fails", opts: { during?: () => void; beforeMerge?: () => void; afterMerge?: (stage: string) => void } = {}) {
  const calls: string[] = [];
  const run: Exec = async (file, args, options) => {
    if (file === "git" && args[0] === "merge") {
      opts.beforeMerge?.();
      const result = await exec(file, args, options);
      const stage = readdirSync(options.cwd).find((d) => d.startsWith("node_modules.update-new-"));
      opts.afterMerge?.(join(options.cwd, stage ?? "missing"));
      return result;
    }
    if (file !== "npm") return exec(file, args, options);
    calls.push(`${file} ${args.slice(0, 2).join(" ")} in ${basename(options.cwd).replace(/-.*$/, "")}`);
    assert.ok(existsSync(join(options.cwd, "package-lock.json")), "npm ci gets the release's lock file");
    mkdirSync(join(options.cwd, "node_modules"));
    writeFileSync(join(options.cwd, "node_modules", "marker"), npm === "fails" ? "partial" : "new");
    opts.during?.();
    if (npm === "fails") return { code: 1, stdout: "", stderr: "npm error network timeout\nnpm error a second line\nnpm error A complete log of this run can be found in: /home/x/.npm/_logs/1.log\n" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

const head = (app: string) => git(app, "rev-parse", "HEAD");
const marker = (app: string) => readFileSync(join(app, "node_modules", "marker"), "utf8");

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof UpdateRefused, `expected UpdateRefused, got ${String(err)}`);
    return err.message;
  }
  assert.fail("the update was not refused");
}

test("a clean checkout fast-forwards to the release tag, installs, and reports both commits", async () => {
  const { app, release } = world();
  release("0.2.0");
  const before = head(app);
  const { run, calls } = tools("installs");
  const done = await applyUpdate({ root: app, tag: "v0.2.0", run });
  assert.equal(done.from, before);
  assert.equal(done.to, git(app, "rev-parse", "v0.2.0^{commit}"));
  assert.equal(head(app), done.to);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.2.0");
  assert.deepEqual(calls, ["npm ci --ignore-scripts in node_modules.update"]);
  assert.equal(marker(app), "new");
  assert.deepEqual(readdirSync(app).filter((d) => d.startsWith("node_modules.update-")), []);
  assert.equal(existsSync(join(app, "node_modules.update-old")), false);
});

test("it stops at a commit the release did not tag, even when main has moved on", async () => {
  const { app, release } = world();
  release("0.2.0");
  release("0.3.0");
  const done = await applyUpdate({ root: app, tag: "v0.2.0", run: tools("installs").run });
  assert.equal(head(app), done.to);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.2.0");
});

test("a checkout with a tracked change is refused and nothing is fetched, merged or installed", async () => {
  const { app, release } = world();
  release("0.2.0");
  writeFileSync(join(app, "VERSION"), "edited by hand");
  const before = head(app);
  const { run, calls } = tools("installs");
  assert.match(await refusal(applyUpdate({ root: app, tag: "v0.2.0", run })), /changes that are not committed/);
  assert.equal(head(app), before);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "edited by hand");
  assert.equal(git(app, "tag", "--list", "v0.2.0"), "", "a refused update fetches nothing");
  assert.deepEqual(calls, []);
  assert.equal(marker(app), "old");
});

test("a checkout that has its own commits is not a fast-forward and is left alone", async () => {
  const { app, release } = world();
  release("0.2.0");
  writeFileSync(join(app, "local.txt"), "mine");
  git(app, "add", ".");
  git(app, "commit", "-m", "local work");
  const before = head(app);
  const { run, calls } = tools("installs");
  assert.match(await refusal(applyUpdate({ root: app, tag: "v0.2.0", run })), /not a fast-forward/);
  assert.equal(head(app), before);
  assert.deepEqual(calls, []);
});

test("a failed npm ci changes nothing in the checkout and says why", async () => {
  const { app, release } = world();
  release("0.2.0");
  const before = head(app);
  const { run, calls } = tools("fails");
  assert.equal(await refusal(applyUpdate({ root: app, tag: "v0.2.0", run })), "npm ci failed: npm error a second line");
  assert.deepEqual(calls, ["npm ci --ignore-scripts in node_modules.update"]);
  assert.equal(head(app), before, "the checkout never moved");
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
  assert.equal(marker(app), "old", "the node_modules that is running was never touched");
  assert.deepEqual(readdirSync(app).filter((d) => d.startsWith("node_modules.update-")), []);
  assert.equal(existsSync(join(app, "node_modules.update-old")), false);
  assert.equal(git(app, "status", "--porcelain", "--untracked-files=no"), "");
});

test("a tag origin does not have is refused with the fetch error and the tree is unchanged", async () => {
  const { app } = world();
  const before = head(app);
  const { run, calls } = tools("installs");
  assert.match(await refusal(applyUpdate({ root: app, tag: "v9.9.9", run })), /could not fetch v9\.9\.9 from origin/);
  assert.equal(head(app), before);
  assert.deepEqual(calls, []);
});

test("a tag whose package.json names another version is refused", async () => {
  const { app, release } = world();
  release("0.2.0", "0.1.5");
  const before = head(app);
  assert.match(await refusal(applyUpdate({ root: app, tag: "v0.2.0", run: tools("installs").run })), /does not carry version 0\.2\.0/);
  assert.equal(head(app), before);
});

test("a tag on a commit that origin's main does not contain is refused", async () => {
  const { app, seed, release } = world();
  release("0.2.0");
  git(seed, "checkout", "-b", "side");
  writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "deorbital", version: "0.3.0" }));
  git(seed, "commit", "-am", "off main");
  git(seed, "tag", "v0.3.0");
  git(seed, "push", "origin", "side", "v0.3.0");
  const before = head(app);
  assert.match(await refusal(applyUpdate({ root: app, tag: "v0.3.0", run: tools("installs").run })), /not part of origin's main branch/);
  assert.equal(head(app), before);
});

test("a checkout on another branch and a subfolder of a repository are each refused", async () => {
  const { app, release } = world();
  release("0.2.0");
  const { run, calls } = tools("installs");
  git(app, "checkout", "-b", "feature");
  assert.match(await refusal(applyUpdate({ root: app, tag: "v0.2.0", run })), /not on the main branch/);
  git(app, "checkout", "main");
  mkdirSync(join(app, "sub"));
  assert.match(await refusal(applyUpdate({ root: join(app, "sub"), tag: "v0.2.0", run })), /not a git checkout of its own/);
  assert.deepEqual(calls, []);
});

test("a tag that is not a plain release number never reaches git", async () => {
  const { app } = world();
  const seen: string[] = [];
  const run: Exec = async (file) => (seen.push(file), { code: 0, stdout: "", stderr: "" });
  for (const tag of ["--upload-pack=touch /tmp/x", "v1.2", "main", "v1.2.3-beta", ""]) {
    assert.match(await refusal(applyUpdate({ root: app, tag, run })), /is not a release tag/);
  }
  assert.deepEqual(seen, []);
});

test("a release that starts tracking a file the checkout ignores does not overwrite it", async () => {
  const { app, seed, release } = world();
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
  assert.match(await refusal(applyUpdate({ root: app, tag: "v0.2.0", run: tools("installs").run })), /could not fast-forward/);
  assert.equal(head(app), before);
  assert.equal(readFileSync(join(app, "local.json"), "utf8"), "this server's own settings");
  assert.equal(marker(app), "old");
});

test("a commit made while npm ci runs is not rolled over: the update stops and keeps it", async () => {
  const { app, release } = world();
  release("0.2.0");
  const during = () => {
    writeFileSync(join(app, "hotfix.txt"), "made by hand");
    git(app, "add", ".");
    git(app, "commit", "-m", "hotfix");
  };
  assert.match(await refusal(applyUpdate({ root: app, tag: "v0.2.0", run: tools("installs", { during }).run })), /changed while the update was installing/);
  assert.equal(readFileSync(join(app, "hotfix.txt"), "utf8"), "made by hand");
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
  assert.equal(marker(app), "old");
});

test("if the new node_modules cannot be put in place, main goes back and the old node_modules stays", async () => {
  const { app, release } = world();
  release("0.2.0");
  const before = head(app);
  const afterMerge = (stage: string) => rmSync(join(stage, "node_modules"), { recursive: true });
  const reason = await refusal(applyUpdate({ root: app, tag: "v0.2.0", run: tools("installs", { afterMerge }).run }));
  assert.match(reason, /could not be put in place/);
  assert.equal(head(app), before);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
  assert.equal(marker(app), "old");
  assert.deepEqual(readdirSync(app).filter((d) => d.startsWith("node_modules.update-")), []);
});

test("a commit an operator adds on main after the last check is kept, not rewound", async () => {
  const { app, seed, release } = world();
  release("0.2.0");
  release("0.3.0");
  const beforeMerge = () => git(app, "pull", "--ff-only", "origin", "main");
  const reason = await refusal(applyUpdate({ root: app, tag: "v0.2.0", run: tools("installs", { beforeMerge }).run }));
  assert.match(reason, /was not rewound/);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.3.0", "the operator's newer commit is still there");
  assert.equal(head(app), git(seed, "rev-parse", "HEAD"));
});

test("a branch switched while npm ci runs stops the update", async () => {
  const { app, release } = world();
  release("0.2.0");
  const during = () => git(app, "checkout", "-q", "-b", "feature");
  assert.match(await refusal(applyUpdate({ root: app, tag: "v0.2.0", run: tools("installs", { during }).run })), /changed while the update was installing/);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
});

test("a release with workspaces is refused before anything is installed", async () => {
  const { app, seed } = world();
  writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "deorbital", version: "0.2.0", workspaces: ["packages/*"] }));
  git(seed, "commit", "-am", "workspaces");
  git(seed, "tag", "v0.2.0");
  git(seed, "push", "origin", "main", "v0.2.0");
  const { run, calls } = tools("installs");
  assert.match(await refusal(applyUpdate({ root: app, tag: "v0.2.0", run })), /uses npm workspaces/);
  assert.deepEqual(calls, []);
});

test("the tag's .npmrc goes into the side folder, and a real offline npm ci with no dependencies still gives a node_modules", async () => {
  const { app, seed } = world();
  writeFileSync(join(seed, ".npmrc"), "engine-strict=true\n");
  writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "deorbital", version: "0.2.0" }));
  writeFileSync(join(seed, "package-lock.json"), JSON.stringify({ name: "deorbital", version: "0.2.0", lockfileVersion: 3, packages: { "": { name: "deorbital", version: "0.2.0" } } }));
  git(seed, "add", ".");
  git(seed, "commit", "-m", "release 0.2.0");
  git(seed, "tag", "v0.2.0");
  git(seed, "push", "origin", "main", "v0.2.0");
  let npmrc = "";
  const run: Exec = (file, args, options) => {
    if (file === "npm") npmrc = readFileSync(join(options.cwd, ".npmrc"), "utf8");
    return exec(file, file === "npm" ? [...args, "--offline"] : args, options);
  };
  await applyUpdate({ root: app, tag: "v0.2.0", run });
  assert.equal(npmrc, "engine-strict=true\n");
  assert.equal(head(app), git(app, "rev-parse", "v0.2.0^{commit}"));
  assert.equal(existsSync(join(app, "node_modules")), true);
  assert.equal(existsSync(join(app, "node_modules", "marker")), false, "the old node_modules was replaced");
});

test("a node_modules.update-old left by an earlier run is cleared", async () => {
  const { app, release } = world();
  release("0.2.0");
  mkdirSync(join(app, "node_modules.update-old"));
  await applyUpdate({ root: app, tag: "v0.2.0", run: tools("installs").run });
  assert.equal(existsSync(join(app, "node_modules.update-old")), false);
  assert.equal(marker(app), "new");
});

test("a node_modules.update-old that is the only copy is not deleted, and nothing changes", async () => {
  const { app, release } = world();
  release("0.2.0");
  rmSync(join(app, "node_modules"), { recursive: true });
  mkdirSync(join(app, "node_modules.update-old"));
  const before = head(app);
  assert.match(await refusal(applyUpdate({ root: app, tag: "v0.2.0", run: tools("installs").run })), /rename it back to node_modules/);
  assert.equal(head(app), before);
  assert.equal(existsSync(join(app, "node_modules.update-old")), true);
});
