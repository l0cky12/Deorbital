import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { BotId, Bots } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { createIsolation, type Isolation, type RunSpec } from "../isolation/isolation.ts";
import { runProcess } from "../providers/process.ts";
import { isRecord } from "../providers/types.ts";
import { BOARD_COLUMNS, BRANCH_STATES, boardColumn, type BoardColumn, type BranchState, type JobStatus } from "./board.ts";
import { CodingJobError } from "./errors.ts";
import {
  CLONE_DIR,
  JOBS_DIR,
  branchFor,
  checkRepoSource,
  ensureClone,
  ensureWorktree,
  makeGit,
  resolveBase,
} from "./git.ts";

export type CodingJob = {
  /** The task queue's id for this job. */
  jobId: string;
  botId: BotId;
  repo: string;
  base: string;
  baseSha: string;
  branch: string;
  /** Where the agent works. A real git worktree, so the Codex CLI's git check passes. */
  worktreePath: string;
  title: string;
  state: BranchState;
  prUrl: string | null;
  pushedAt: string | null;
  createdAt: string;
};

export type BoardItem = { jobId: string; status: JobStatus; branch: CodingJob | null };

type Row = {
  job_id: string;
  bot_id: string;
  repo: string;
  base_branch: string;
  base_sha: string;
  branch: string;
  worktree_path: string;
  title: string;
  state: string;
  pr_url: string | null;
  pushed_at: string | null;
  created_at: string;
};

const COLUMNS = "job_id, bot_id, repo, base_branch, base_sha, branch, worktree_path, title, state, pr_url, pushed_at, created_at";
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const BASE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const GH_STATE: Record<string, BranchState> = { OPEN: "pr_open", MERGED: "merged", CLOSED: "closed" };

function toJob(r: Row): CodingJob {
  const state = BRANCH_STATES.find((s) => s === r.state);
  if (!state) throw new Error(`job ${r.job_id} has unknown branch state "${r.state}"`);
  return {
    jobId: r.job_id,
    botId: r.bot_id as BotId,
    repo: r.repo,
    base: r.base_branch,
    baseSha: r.base_sha,
    branch: r.branch,
    worktreePath: r.worktree_path,
    title: r.title,
    state,
    prUrl: r.pr_url,
    pushedAt: r.pushed_at,
    createdAt: r.created_at,
  };
}

/** One at a time per key. Two jobs for one bot must not clone or add worktrees to the same repository at once. */
const tails = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (tails.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  tails.set(key, tail);
  void tail.then(() => tails.get(key) === tail && tails.delete(key));
  return run;
}

const firstLine = (text: string): string => (text.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, 72);

export function createCodingJobs(
  db: DatabaseSync,
  bots: Pick<Bots, "get">,
  opts: { gitCommand?: string; ghCommand?: string; isolation?: Isolation } = {},
) {
  const isolation = opts.isolation ?? createIsolation("worktree");
  const git = makeGit(opts.gitCommand);
  const gh = (args: string[], cwd: string, stdin?: string) => runProcess(opts.ghCommand ?? "gh", args, { cwd, stdin });

  function find(owner: OwnerId, jobId: string): CodingJob | undefined {
    const row = db.prepare(`SELECT ${COLUMNS} FROM job_branches WHERE owner_id = ? AND job_id = ?`).get(owner, jobId) as Row | undefined;
    return row && toJob(row);
  }
  function must(owner: OwnerId, jobId: string): CodingJob {
    const job = find(owner, jobId);
    if (!job) throw new CodingJobError("not_found", `job ${jobId} has no branch`);
    return job;
  }
  /** The bot's clone. It always exists once a job was prepared, so it is a safe place to run `gh` from. */
  const cloneOf = (job: CodingJob): string => join(dirname(dirname(job.worktreePath)), CLONE_DIR);

  function setState(owner: OwnerId, jobId: string, state: BranchState, fields: { prUrl?: string; pushed?: boolean } = {}): CodingJob {
    db.prepare(
      `UPDATE job_branches SET state = ?, pr_url = COALESCE(?, pr_url),
              pushed_at = CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE pushed_at END
        WHERE owner_id = ? AND job_id = ?`,
    ).run(state, fields.prUrl ?? null, fields.pushed ? 1 : 0, owner, jobId);
    return must(owner, jobId);
  }

  async function readPr(target: string, cwd: string): Promise<{ url: string; state: BranchState }> {
    const { stdout } = await gh(["pr", "view", target, "--json", "url,state"], cwd);
    const pr: unknown = JSON.parse(stdout);
    const state = isRecord(pr) && typeof pr.state === "string" ? GH_STATE[pr.state] : undefined;
    if (!isRecord(pr) || typeof pr.url !== "string" || !state) throw new Error("gh returned a pull request this build cannot read");
    return { url: pr.url, state };
  }

  /**
   * Commit whatever the agent left in the worktree, then push the job branch, and only that branch.
   * Safe to run again: with nothing new it changes nothing.
   */
  async function publish(owner: OwnerId, jobId: string): Promise<CodingJob> {
    const job = must(owner, jobId);
    if (job.state === "merged" || job.state === "closed") {
      throw new CodingJobError("invalid", `the pull request for job ${jobId} is already ${job.state}`);
    }
    const wt = job.worktreePath;
    const head = await git(["symbolic-ref", "--short", "HEAD"], wt).catch(() => "");
    if (head !== job.branch) {
      throw new CodingJobError("invalid", `the worktree is on ${head ? `"${head}"` : "a detached HEAD"}, not ${job.branch}`);
    }

    await git(["add", "-A"], wt);
    if ((await git(["status", "--porcelain"], wt)) !== "") {
      const name = bots.get(owner, job.botId)?.name ?? "Deorbital bot";
      await git(
        ["-c", `user.name=${name}`, "-c", `user.email=bot-${job.botId}@deorbital.local`, "commit", "-m", `${job.title}\n\nDeorbital job ${job.jobId}`],
        wt,
      );
    }
    const ahead = Number(await git(["rev-list", "--count", `${job.baseSha}..HEAD`], wt));
    if (ahead === 0) return job.state === "prepared" ? setState(owner, jobId, "empty") : job;

    await git(["push", "origin", `refs/heads/${job.branch}:refs/heads/${job.branch}`], wt);
    return setState(owner, jobId, job.state === "pr_open" ? "pr_open" : "pushed", { pushed: true });
  }

  return {
    get: find,

    /**
     * Give a coding job its own branch and worktree in the bot's repository. Safe to run again for the same job:
     * it reuses whatever an earlier run already made.
     */
    async prepare(owner: OwnerId, input: { jobId: string; botId: BotId; prompt: string; repo: string; base?: string }): Promise<CodingJob> {
      const { jobId, botId, repo } = input;
      if (!JOB_ID.test(jobId)) throw new CodingJobError("invalid", "a job id is letters, digits, dashes and underscores");
      const title = firstLine(input.prompt);
      if (title === "") throw new CodingJobError("invalid", "a job needs a task");
      try {
        checkRepoSource(repo);
      } catch (err) {
        throw new CodingJobError("invalid", (err as Error).message);
      }
      if (input.base !== undefined && !BASE_BRANCH.test(input.base)) throw new CodingJobError("invalid", `"${input.base}" is not a branch name`);
      const bot = bots.get(owner, botId);
      if (!bot) throw new CodingJobError("not_found", "no such bot");
      if (input.base !== undefined) {
        await git(["check-ref-format", `refs/heads/${input.base}`], bot.workspacePath).catch(() => {
          throw new CodingJobError("invalid", `"${input.base}" is not a branch name`);
        });
      }

      return serialized(bot.workspacePath, async () => {
        const existing = find(owner, jobId);
        if (existing && (existing.botId !== botId || existing.repo !== repo)) {
          throw new CodingJobError("conflict", `job ${jobId} already has a branch in ${existing.repo}`);
        }
        const workspace = realpathSync(bot.workspacePath);
        const clone = await ensureClone(git, workspace, repo).catch((err: Error) => {
          throw /already works on/.test(err.message) ? new CodingJobError("conflict", err.message) : err;
        });
        const { base, sha } = existing ? { base: existing.base, sha: existing.baseSha } : await resolveBase(git, clone, input.base);
        const branch = branchFor(jobId);
        const worktreePath = join(workspace, JOBS_DIR, jobId);
        await ensureWorktree(git, clone, worktreePath, branch, sha);
        if (!existing) {
          db.prepare(
            `INSERT INTO job_branches (owner_id, job_id, bot_id, repo, base_branch, base_sha, branch, worktree_path, title)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(owner, jobId, botId, repo, base, sha, branch, worktreePath, title);
        }
        return must(owner, jobId);
      });
    },

    publish,

    /**
     * Run a command for the job, in its worktree, through the isolation backend. This is the one door for
     * anything a job executes. Git, `gh` and the push guard stay on the host and never go through it.
     */
    run(owner: OwnerId, jobId: string, command: string, args: string[], opts: Pick<RunSpec, "stdin" | "signal"> = {}) {
      return isolation.run({ command, args, workspace: must(owner, jobId).worktreePath, ...opts });
    },

    /**
     * The one-button pull request. Publishes the branch if needed, then opens a pull request for it. If one
     * already exists, whether from this record or from a run that stopped before recording it, it is reused,
     * so pressing the button twice never opens two. Deorbital never merges.
     */
    async openPullRequest(owner: OwnerId, jobId: string, opts: { title?: string; body?: string } = {}): Promise<CodingJob> {
      const known = must(owner, jobId);
      if (known.prUrl) return known;
      const job = await publish(owner, jobId);
      if (job.state === "empty") throw new CodingJobError("invalid", "this job made no changes, so there is nothing to review");

      const existing = await readPr(job.branch, cloneOf(job)).catch(() => undefined);
      if (existing) return setState(owner, jobId, existing.state, { prUrl: existing.url });

      const commits = await git(["log", "--reverse", "--format=- %s", `${job.baseSha}..HEAD`], job.worktreePath);
      const body = opts.body ?? `Opened by Deorbital for job ${job.jobId}.\n\nCommits:\n${commits}\n\nReview before merging. Deorbital never merges.`;
      const { stdout } = await gh(
        ["pr", "create", "--base", job.base, "--head", job.branch, "--title", opts.title ?? job.title, "--body-file", "-"],
        job.worktreePath,
        body,
      );
      const url = stdout.trim().split("\n").pop() ?? "";
      if (!/^https?:\/\/\S+$/.test(url)) throw new Error(`gh did not return a pull request address: ${stdout.trim().slice(0, 200)}`);
      return setState(owner, jobId, "pr_open", { prUrl: url });
    },

    /** Read the pull request's state from GitHub, so a merged or closed one moves its job to Done. */
    async syncPullRequest(owner: OwnerId, jobId: string): Promise<CodingJob> {
      const job = must(owner, jobId);
      if (!job.prUrl) throw new CodingJobError("invalid", "this job has no pull request yet");
      const pr = await readPr(job.prUrl, cloneOf(job));
      return pr.state === job.state ? job : setState(owner, jobId, pr.state);
    },

    /** Group jobs from the task queue into the four board columns, with each coding job's branch attached. */
    board(owner: OwnerId, jobs: readonly { id: string; status: JobStatus }[]): Record<BoardColumn, BoardItem[]> {
      const rows =
        jobs.length === 0
          ? []
          : (db
              .prepare(`SELECT ${COLUMNS} FROM job_branches WHERE owner_id = ? AND job_id IN (${jobs.map(() => "?").join(",")})`)
              .all(owner, ...jobs.map((j) => j.id)) as Row[]);
      const branches = new Map(rows.map((r) => [r.job_id, toJob(r)]));
      const board = Object.fromEntries(BOARD_COLUMNS.map((c) => [c, [] as BoardItem[]])) as Record<BoardColumn, BoardItem[]>;
      for (const job of jobs) {
        const branch = branches.get(job.id) ?? null;
        board[boardColumn(job.status, branch?.state ?? null)].push({ jobId: job.id, status: job.status, branch });
      }
      return board;
    },
  };
}

export type CodingJobs = ReturnType<typeof createCodingJobs>;
