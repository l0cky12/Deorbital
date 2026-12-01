import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { runProcess } from "../providers/process.ts";

export const JOB_BRANCH_PREFIX = "deorbital/job-";
/** Inside a bot's workspace: the clone, and one worktree per job. */
export const CLONE_DIR = "repo";
export const JOBS_DIR = "jobs";

export const branchFor = (jobId: string): string => `${JOB_BRANCH_PREFIX}${jobId}`;

/** Runs git in `cwd` and returns trimmed stdout. Never prompts for credentials, so a clone cannot hang. */
export type Git = (args: string[], cwd: string, stdin?: string) => Promise<string>;
export const makeGit =
  (command = "git"): Git =>
  async (args, cwd, stdin) =>
    (await runProcess(command, args, { cwd, stdin, env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } })).stdout.trim();

/**
 * Stops anything running in a job worktree, the agent included, from pushing anywhere but its own job branch.
 * It allows only `origin`, only `refs/heads/deorbital/job-<name of the worktree folder>`, and never a delete.
 * The branch comes from the folder, not from HEAD, so `git checkout -b other` does not widen it. Checkouts
 * outside `jobs/`, such as the clone itself, may not push at all.
 *
 * This is a client-side hook, so `git push --no-verify` skips it. Protect the default branch on the remote
 * for a limit that cannot be skipped.
 */
const PRE_PUSH = `#!/bin/sh
top=$(git rev-parse --show-toplevel) || exit 1
if [ "$(basename "$(dirname "$top")")" != "${JOBS_DIR}" ]; then
  echo "deorbital: pushing from this checkout is not allowed" >&2
  exit 1
fi
if [ "$1" != "origin" ]; then
  echo "deorbital: a job may only push to origin" >&2
  exit 1
fi
allowed="refs/heads/${JOB_BRANCH_PREFIX}$(basename "$top")"
while read -r local_ref local_sha remote_ref remote_sha; do
  case "$local_sha" in
    *[!0]*) ;;
    *) echo "deorbital: a job may not delete branches" >&2; exit 1 ;;
  esac
  if [ "$remote_ref" != "$allowed" ]; then
    echo "deorbital: this job may only push $allowed, not $remote_ref" >&2
    exit 1
  fi
done
exit 0
`;

/**
 * A repository to clone: an absolute path, a URL, or an scp-style address. `git clone` treats a leading dash as
 * an option and `ext::` style addresses as commands, so those are refused.
 */
export function checkRepoSource(repo: string): void {
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(repo) || /^[\w.-]+@[\w.-]+:/.test(repo);
  if (repo.startsWith("-") || /^[a-z0-9+.-]+::/i.test(repo) || !(url || isAbsolute(repo))) {
    throw new Error(`"${repo}" is not an absolute path or a repository URL`);
  }
}

/** Put the push guard in place. Safe to run again. The clone's own config wins over the user's global hooks. */
async function installGuard(git: Git, clonePath: string): Promise<void> {
  const hooks = join(clonePath, ".git", "deorbital-hooks");
  mkdirSync(hooks, { recursive: true });
  const file = join(hooks, "pre-push");
  writeFileSync(file, PRE_PUSH);
  chmodSync(file, 0o755);
  await git(["config", "core.hooksPath", hooks], clonePath);
}

/**
 * The bot's clone of `repo`, made on first use and refreshed after. A clone that points at a different
 * repository is an error: one bot works on one repository.
 */
export async function ensureClone(git: Git, workspace: string, repo: string): Promise<string> {
  checkRepoSource(repo);
  const clonePath = join(workspace, CLONE_DIR);
  if (existsSync(join(clonePath, ".git"))) {
    const origin = await git(["remote", "get-url", "origin"], clonePath);
    if (origin !== repo) throw new Error(`this bot already works on ${origin}`);
    await git(["fetch", "origin", "--prune"], clonePath);
  } else {
    await git(["clone", "--", repo, clonePath], workspace);
  }
  await installGuard(git, clonePath);
  return clonePath;
}

/** The base branch name and the commit it points at on origin. Without `base`, origin's default branch. */
export async function resolveBase(git: Git, clonePath: string, base?: string): Promise<{ base: string; sha: string }> {
  let name = base;
  if (!name) {
    const head = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], clonePath).catch(() => "");
    if (!head.startsWith("origin/")) throw new Error("the repository has no default branch on origin");
    name = head.slice("origin/".length);
  }
  const sha = await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}^{commit}`], clonePath).catch(
    () => "",
  );
  if (sha === "") throw new Error(`the base branch "${name}" does not exist on origin`);
  return { base: name, sha };
}

/** Folder to branch for every worktree of the clone, from `git worktree list`. */
async function worktreeBranches(git: Git, clonePath: string): Promise<Map<string, string>> {
  const out = await git(["worktree", "list", "--porcelain"], clonePath);
  const found = new Map<string, string>();
  for (const block of out.split("\n\n")) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (path && branch) found.set(path, branch);
  }
  return found;
}

/**
 * The job's worktree on its own branch, started from `baseSha`. If a previous run already made it, that one
 * is reused, so a crash between making the worktree and recording it leaves nothing to clean up by hand.
 */
export async function ensureWorktree(
  git: Git,
  clonePath: string,
  worktreePath: string,
  branch: string,
  baseSha: string,
): Promise<void> {
  await git(["worktree", "prune"], clonePath);
  const existing = (await worktreeBranches(git, clonePath)).get(existsSync(worktreePath) ? realpathSync(worktreePath) : worktreePath);
  if (existing === branch) return;
  if (existing !== undefined) throw new Error(`${worktreePath} is already a worktree for branch ${existing}`);

  mkdirSync(join(worktreePath, ".."), { recursive: true });
  const branchExists = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], clonePath).then(
    () => true,
    () => false,
  );
  await git(
    branchExists
      ? ["worktree", "add", "--", worktreePath, branch]
      : ["worktree", "add", "-b", branch, "--", worktreePath, baseSha],
    clonePath,
  );
}
