import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { startUpdate, type UpdateOptions } from "../../src/updates/apply.ts";
import { exec, type Exec } from "../../src/updates/exec.ts";
import { type Journal, readJournal } from "../../src/updates/journal.ts";

// Real git repositories in a temp folder for the update tests: "origin" is a bare repository next to the app clone, so nothing
// reaches GitHub or the checkout the tests run from. npm, cargo and the install script are fakes that record what they were asked.

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** An origin with release 0.1.0 tagged, a seed clone to publish more releases from, and the app clone that runs 0.1.0. */
export function world(tmp: string) {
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

export type FakeTools = {
  npm?: "installs" | "fails";
  typecheck?: "passes" | "fails";
  /** Whether cargo exists here, and whether its build works. */
  cargo?: "missing" | "builds" | "fails";
  /** Runs while npm is "installing". */
  during?: () => void;
  /** Runs around git's merge. `afterMerge` is given the folder npm installed into. */
  beforeMerge?: () => void;
  afterMerge?: (stage: string) => void;
};

/**
 * Real git, and fakes for the rest: npm ci writes a "new" marker (or a partial one before it fails), `npm run typecheck` passes or
 * prints a compiler error, cargo is missing, builds or fails. `calls` lists what ran, for the programs that are fakes.
 */
export function tools({ npm = "installs", typecheck = "passes", cargo = "missing", during, beforeMerge, afterMerge }: FakeTools = {}) {
  const calls: string[] = [];
  const run: Exec = async (file, args, options) => {
    if (file === "git" && args[0] === "merge") {
      beforeMerge?.();
      const result = await exec(file, args, options);
      const stage = readdirSync(options.cwd).find((d) => d.startsWith("node_modules.update-new-"));
      afterMerge?.(join(options.cwd, stage ?? "missing"));
      return result;
    }
    if (file === "cargo") {
      calls.push(`cargo ${args.join(" ")}`);
      if (cargo === "missing") return { code: 127, stdout: "", stderr: "spawn cargo ENOENT" };
      if (args[0] === "build" && cargo === "fails") return { code: 101, stdout: "", stderr: "error: could not compile `deorbital-desktop`\n" };
      return { code: 0, stdout: "", stderr: "" };
    }
    if (file === "sh") {
      calls.push(`sh ${args.join(" ")}`);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (file !== "npm") return exec(file, args, options);
    if (args[0] === "run") {
      calls.push(`npm ${args.join(" ")}`);
      return typecheck === "passes" ? { code: 0, stdout: "", stderr: "" } : { code: 2, stdout: "src/main.ts(1,1): error TS2304: Cannot find name 'boom'.\n", stderr: "" };
    }
    calls.push(`${file} ${args.slice(0, 2).join(" ")} in ${basename(options.cwd).replace(/-.*$/, "")}`);
    assert.ok(existsSync(join(options.cwd, "package-lock.json")), "npm ci gets the release's lock file");
    mkdirSync(join(options.cwd, "node_modules"));
    writeFileSync(join(options.cwd, "node_modules", "marker"), npm === "fails" ? "partial" : "new");
    during?.();
    if (npm === "fails") return { code: 1, stdout: "", stderr: "npm error network timeout\nnpm error a second line\nnpm error A complete log of this run can be found in: /home/x/.npm/_logs/1.log\n" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

/** Where the update journal of the app clone in `world` lives. */
export const dataDirOf = (app: string): string => join(dirname(app), "data");

/** Starts an update of `app` and waits for its steps to end. `restarts` counts how often it asked for the process to be restarted. */
export async function update(app: string, tag: string, run: Exec, over: Partial<UpdateOptions> = {}): Promise<{ journal: Journal; restarts: number }> {
  const dataDir = dataDirOf(app);
  let restarts = 0;
  const started = await startUpdate({ root: app, dataDir, tag, fromVersion: "0.1.0", restart: () => void restarts++, snapshotDb: async () => "/data/backups/app-before-update.db", run, desktopInstalled: () => false, ...over });
  await started.finished;
  return { journal: readJournal(dataDir)!, restarts };
}
