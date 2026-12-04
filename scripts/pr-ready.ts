// Says whether a pull request is ready: every check green and no review thread waiting on the author.
// Usage: node scripts/pr-ready.ts <pr number> [owner/repo]. Exits 1 with the reasons while it is not ready. Reads only; never merges.
import { execFileSync } from "node:child_process";

export type Check = { name: string; state: "pass" | "pending" | "fail" };
export type Thread = { resolved: boolean; url: string; lastAuthor: string };

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** Reads gh's `statusCheckRollup`, which mixes check runs and commit statuses and keeps every rerun, so the latest run of each name wins. */
export function parseChecks(rollup: unknown): Check[] {
  if (!Array.isArray(rollup)) return [];
  const latest = new Map<string, { at: string; check: Check }>();
  for (const node of rollup as Record<string, unknown>[]) {
    const status = node.__typename === "StatusContext";
    const name = String(status ? node.context : node.name);
    const state = String(node.state);
    const check: Check = status
      ? { name, state: state === "SUCCESS" ? "pass" : state === "PENDING" || state === "EXPECTED" ? "pending" : "fail" }
      : node.status !== "COMPLETED"
        ? { name, state: "pending" }
        : { name, state: PASSED.has(String(node.conclusion)) ? "pass" : "fail" };
    const key = `${node.workflowName ?? ""}/${name}`;
    const at = String(node.startedAt ?? "");
    if (!latest.has(key) || at >= latest.get(key)!.at) latest.set(key, { at, check });
  }
  return [...latest.values()].map((x) => x.check);
}

export function parseThreads(reply: unknown): Thread[] {
  type Reply = { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: unknown; pageInfo?: { hasNextPage?: boolean } } } } } };
  const threads = (reply as Reply)?.data?.repository?.pullRequest?.reviewThreads;
  const nodes = threads?.nodes;
  if (!Array.isArray(nodes)) throw new Error("The review thread reply has no reviewThreads.nodes.");
  if (threads?.pageInfo?.hasNextPage) throw new Error("The PR has more than 100 review threads, so some were not read.");
  return nodes.map((t: { isResolved: boolean; comments: { nodes: { url: string; author: { login: string } | null }[] } }) => {
    const last = t.comments.nodes.at(-1);
    return { resolved: t.isResolved, url: last?.url ?? "", lastAuthor: last?.author?.login ?? "" };
  });
}

/** Feeds a note only. None of this repo's 40 latest PRs shows a reviewer comment, so requiring one would block every PR. */
export function countOtherVoices(pr: { author?: { login?: string }; reviews?: { author?: { login?: string } }[]; comments?: { author?: { login?: string } }[] }): number {
  const me = pr.author?.login;
  return [...(pr.reviews ?? []), ...(pr.comments ?? [])].filter((x) => x.author?.login && x.author.login !== me).length;
}

/** A thread whose last comment is the author's counts as answered. */
export function evaluate(checks: Check[], threads: Thread[], author: string): string[] {
  const problems: string[] = [];
  if (checks.length === 0) problems.push("No checks have reported on the head commit yet.");
  for (const c of checks) {
    if (c.state === "fail") problems.push(`Check failed: ${c.name}`);
    if (c.state === "pending") problems.push(`Check still running: ${c.name}`);
  }
  for (const t of threads) if (!t.resolved && t.lastAuthor !== author) problems.push(`Review thread waiting for the author: ${t.url}`);
  return problems;
}

const THREADS = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved comments(last:1){nodes{url author{login}}}}}}}}`;

function gh(args: string[]): unknown {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8" }));
}

if (import.meta.main) {
  const [num, repo = (gh(["repo", "view", "--json", "nameWithOwner"]) as { nameWithOwner: string }).nameWithOwner] = process.argv.slice(2);
  if (!/^\d+$/.test(num ?? "")) {
    console.error("Usage: node scripts/pr-ready.ts <pr number> [owner/repo]");
    process.exit(2);
  }
  const [owner, name] = repo.split("/");
  const pr = gh(["pr", "view", num!, "--repo", repo, "--json", "author,reviews,comments,statusCheckRollup"]) as Parameters<typeof countOtherVoices>[0] & { statusCheckRollup: unknown };
  const threads = parseThreads(gh(["api", "graphql", "-f", `query=${THREADS}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `n=${num}`]));
  const problems = evaluate(parseChecks(pr.statusCheckRollup), threads, pr.author?.login ?? "");
  for (const p of problems) console.error(p);
  if (countOtherVoices(pr) === 0) console.log("Note: nobody but the author has reviewed or commented, so there is no reviewer verdict to report. Do not say the reviewer approved.");
  console.log(problems.length ? `Not ready: ${problems.length} thing(s) to fix.` : "Ready: every check is green and no review thread is waiting.");
  process.exit(problems.length ? 1 : 0);
}
