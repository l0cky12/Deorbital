import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { createCodingJobs } from "../src/coding/jobs.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { ENGINES, createIsolation, engineArgs, findEngine, type Engine, type Isolation } from "../src/isolation/isolation.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const IMAGE = "alpine:3.20";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "deorbital-isolation-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Does this engine really run a command here? An installed engine can still be unusable (no daemon, no user namespaces). */
function usable(engine: Engine): boolean {
  const probe = {
    podman: ["podman", "run", "--rm", IMAGE, "true"],
    docker: ["docker", "run", "--rm", IMAGE, "true"],
    bwrap: ["bwrap", "--ro-bind", "/", "/", "true"],
  }[engine];
  return spawnSync(probe[0]!, probe.slice(1), { stdio: "ignore", timeout: 120_000 }).status === 0;
}
const available = ENGINES.filter(usable);
const skipUnless = (engine: Engine) => (available.includes(engine) ? false : `${engine} is not usable on this machine`);
const sandbox = (engine: Engine) => createIsolation("container", { engine, image: IMAGE });

/** A workspace folder with one file, next to a secret the job must not see. */
function workspace() {
  const dir = join(tmp, "workspace");
  mkdirSync(dir);
  writeFileSync(join(dir, "task.txt"), "inside\n");
  const secret = join(tmp, "secret.txt");
  writeFileSync(secret, "outside\n");
  return { dir, secret };
}
const sh = (iso: Isolation, dir: string, script: string) => iso.run({ command: "sh", args: ["-c", script], workspace: dir });

test("findEngine prefers podman, then docker, then bwrap, and skips directories that lack them", () => {
  const bin = (...names: string[]) => {
    const dir = mkdtempSync(join(tmp, "bin-"));
    for (const n of names) {
      writeFileSync(join(dir, n), "#!/bin/sh\n");
      chmodSync(join(dir, n), 0o755);
    }
    return dir;
  };
  assert.equal(findEngine(`${bin("bwrap")}:${bin("docker")}:${bin("podman")}`), "podman");
  assert.equal(findEngine(`${bin("bwrap")}:${bin("docker")}`), "docker");
  assert.equal(findEngine(`/nonexistent:${bin("bwrap")}`), "bwrap");
  assert.equal(findEngine(`/nonexistent:${bin()}`), undefined);
  assert.equal(findEngine(""), undefined);
});

test("the container backend fails when it is made, not at the first job, if no engine exists", () => {
  const saved = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    assert.throws(() => createIsolation("container"), /podman, docker, bwrap/);
  } finally {
    process.env.PATH = saved;
  }
});

test("engine arguments mount one writable folder and a read-only .git, and map the user the way each engine needs", () => {
  const spec = { command: "agent", args: ["--go"], workspace: "/w" };
  const withGit = { workspace: "/w", gitPath: "/w/.git" };
  const joined = (a: string[]) => a.join(" ");

  const docker = engineArgs("docker", IMAGE, spec, withGit);
  assert.match(joined(docker), /--mount type=bind,src=\/w,dst=\/workspace --mount type=bind,src=\/w\/\.git,dst=\/workspace\/\.git,readonly/);
  assert.deepEqual(docker.slice(-3), [IMAGE, "agent", "--go"]);
  assert.ok(docker.includes("--user") && !docker.includes("--userns=keep-id"));
  for (const flag of ["--rm", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges"]) assert.ok(docker.includes(flag), flag);

  const podman = engineArgs("podman", IMAGE, spec, withGit);
  assert.ok(podman.includes("--userns=keep-id") && !podman.includes("--user"), "rootless podman keeps the user id; --user would land on a sub-uid");

  const bwrap = engineArgs("bwrap", IMAGE, spec, withGit);
  assert.match(joined(bwrap), /--bind \/w \/workspace --ro-bind \/w\/\.git \/workspace\/\.git --chdir \/workspace -- agent --go$/);
  assert.ok(bwrap.includes("--clearenv") && bwrap.includes("--unshare-all"));
  assert.ok(!bwrap.includes(IMAGE), "bwrap has no image");

  for (const engine of ENGINES) {
    assert.ok(!joined(engineArgs(engine, IMAGE, spec, { workspace: "/w", gitPath: null })).includes(".git"), `${engine} mounts no .git when there is none`);
  }
});

test("a container refuses a workspace that does not exist or that a mount cannot hold", async () => {
  const iso = sandbox(available[0] ?? "docker");
  await assert.rejects(iso.run({ command: "true", args: [], workspace: join(tmp, "missing") }), /not an existing absolute folder/);
  const odd = join(tmp, "a,b");
  mkdirSync(odd);
  await assert.rejects(iso.run({ command: "true", args: [], workspace: odd }), /comma or a newline/);
});

test("the worktree backend runs on the host, so it can read outside its workspace. That is the gap the container closes", async () => {
  const { dir, secret } = workspace();
  const iso = createIsolation("worktree");
  assert.equal((await sh(iso, dir, "pwd")).stdout.trim(), dir);
  assert.equal((await sh(iso, dir, `cat ${secret}`)).stdout, "outside\n");
});

for (const engine of ENGINES) {
  test(`${engine}: a job sees only its workspace, and cannot reach the host`, { skip: skipUnless(engine), timeout: 120_000 }, async () => {
    const { dir, secret } = workspace();
    const iso = sandbox(engine);
    process.env.DEORBITAL_TEST_HOST_SECRET = "from-host-env";
    try {
      assert.equal((await sh(iso, dir, "pwd; cat task.txt")).stdout, "/workspace\ninside\n", "it runs in the workspace, which holds the task");
      await assert.rejects(sh(iso, dir, `cat ${secret}`), /No such file/, "a file next to the workspace is invisible");
      await assert.rejects(sh(iso, dir, `test -e ${homedir()}`), /exited with code 1/, "the user's home is invisible");
      assert.equal((await sh(iso, dir, "env")).stdout.includes("from-host-env"), false, "the host environment does not cross in");
      await assert.rejects(sh(iso, dir, "touch /usr/x"), /(Read-only|Permission denied)/, "the rest of the filesystem is not writable");

      await sh(iso, dir, "echo made > made.txt");
      assert.equal(readFileSync(join(dir, "made.txt"), "utf8"), "made\n", "what it writes in the workspace reaches the host");
      assert.equal(statSync(join(dir, "made.txt")).uid, process.getuid!(), "and belongs to the host user, so the host can clean it up");
      assert.equal((await sh(iso, dir, "cat /workspace/made.txt")).stdout, "made\n");
      assert.equal((await iso.run({ command: "cat", args: [], workspace: dir, stdin: "prompt on stdin" })).stdout, "prompt on stdin");
    } finally {
      delete process.env.DEORBITAL_TEST_HOST_SECRET;
    }
  });
}

test("docker: aborting a job removes its container", { skip: skipUnless("docker"), timeout: 120_000 }, async () => {
  const { dir } = workspace();
  const abort = new AbortController();
  const running = sandbox("docker").run({ command: "sleep", args: ["60"], workspace: dir, signal: abort.signal });
  const names = () => execFileSync("docker", ["ps", "--filter", "name=deorbital-job-", "--format", "{{.Names}}"], { encoding: "utf8" }).trim();
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 100));
  };
  await until(() => names() !== "");
  assert.notEqual(names(), "", "the container started");
  abort.abort();
  await assert.rejects(running);
  await until(() => names() === "");
  assert.equal(names(), "", "the container is gone");
});

// The real path: a prepared job, a command through `jobs.run`, and the host's git afterwards.
const engineForJob = available.find((e) => e !== "podman");
test(
  "jobs.run works in the job's worktree inside the sandbox, and the host's own git still publishes the result",
  { skip: engineForJob ? false : "no container engine is usable on this machine", timeout: 120_000 },
  async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
    const remote = join(tmp, "origin.git");
    const seed = join(tmp, "seed");
    git(tmp, "init", "--bare", "-b", "main", remote);
    git(tmp, "init", "-b", "main", seed);
    writeFileSync(join(seed, "app.txt"), "v1\n");
    git(seed, "add", "-A");
    git(seed, "-c", "user.name=a", "-c", "user.email=a@example.test", "commit", "-m", "initial");
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "origin", "main");

    const db = openDb(join(tmp, "app.db"));
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
    const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
    const bot = bots.create(LOCAL_OWNER, { name: "Coder", instructions: "", selection: { providerId: provider.id, model: "m" }, tools: [] });
    const jobs = createCodingJobs(db, bots, { isolation: sandbox(engineForJob!) });
    const job = await jobs.prepare(LOCAL_OWNER, { jobId: "1", botId: bot.id, prompt: "Change app", repo: remote });
    const dotGit = readFileSync(join(job.worktreePath, ".git"), "utf8");

    await jobs.run(LOCAL_OWNER, "1", "sh", ["-c", "echo v2 > app.txt"]);
    assert.equal(readFileSync(join(job.worktreePath, "app.txt"), "utf8"), "v2\n");

    await assert.rejects(jobs.run(LOCAL_OWNER, "1", "sh", ["-c", "echo gitdir: /elsewhere > .git"]), /(Read-only|busy|Permission denied)/);
    assert.equal(readFileSync(join(job.worktreePath, ".git"), "utf8"), dotGit, "a job cannot repoint the worktree's .git");
    const insideGit = await jobs.run(LOCAL_OWNER, "1", "sh", ["-c", "git status 2>&1 || true"]).then((r) => r.stdout, () => "");
    assert.doesNotMatch(insideGit, /Changes not staged/, "the clone's git directory is not mounted, so git cannot run inside");

    const published = await jobs.publish(LOCAL_OWNER, "1");
    assert.equal(published.state, "pushed");
    assert.equal(git(remote, "show", "deorbital/job-1:app.txt"), "v2");
    assert.ok(existsSync(join(job.worktreePath, ".git")));
  },
);
