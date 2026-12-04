// Requires a regression test in every pull request that fixes a bug.
// CI runs it with the PR in the environment: node scripts/fix-pr-lint.ts
import { execFileSync } from "node:child_process";

export type FixPr = {
  title: string;
  body: string;
  /** Every path the PR changes. */
  files: string[];
  /** The issues this PR closes (see `closedIssues`) that carry the `bug` label. */
  bugIssues: number[];
};

const CLOSING_LINE = /^(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?):? #(\d+)\s*$/gim;

/** Issue numbers the body closes with a line of its own, such as "Fixes #12". A mention inside a sentence closes nothing here. */
export function closedIssues(body: string): number[] {
  return [...body.matchAll(CLOSING_LINE)].map((m) => Number(m[1]));
}

/** The reason on a "No test: <reason>" line, or undefined when the body has no such line. */
export function noTestReason(body: string): string | undefined {
  const m = /^No test:(.*)$/im.exec(body);
  return m ? m[1]!.trim() : undefined;
}

/** A fix has a `fix` title (`fix:`, `fix(scope):`, `fix!:`) or closes an issue labelled `bug`. */
export function isFix(pr: FixPr): boolean {
  return /^fix(\(.*?\))?!?:/i.test(pr.title.trim()) || pr.bugIssues.length > 0;
}

/** Returns what is wrong with the PR, or an empty list. */
export function checkFixPr(pr: FixPr): string[] {
  if (!isFix(pr)) return [];
  const reason = noTestReason(pr.body);
  if (reason === "") return [`"No test:" needs a reason after it, for example "No test: the page was removed".`];
  if (reason !== undefined) return [];
  if (pr.files.some((f) => f.startsWith("test/"))) return [];
  return [`This PR fixes a bug but changes no file under test/. Add a test that fails without the fix, or put a line "No test: <reason>" in the body.`];
}

function gh(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

if (import.meta.main) {
  const { PR_TITLE = "", PR_BODY = "", PR_NUMBER, GITHUB_REPOSITORY } = process.env;
  if (!PR_NUMBER || !GITHUB_REPOSITORY) throw new Error("Set PR_NUMBER and GITHUB_REPOSITORY.");
  const files = gh(["api", "--paginate", `repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}/files`, "--jq", ".[].filename"]).split("\n").filter(Boolean);
  const bugIssues = closedIssues(PR_BODY).filter((n) => {
    const labels = gh(["api", `repos/${GITHUB_REPOSITORY}/issues/${n}`, "--jq", "[.labels[].name]|join(\",\")"]).trim().split(",");
    return labels.includes("bug");
  });
  const problems = checkFixPr({ title: PR_TITLE, body: PR_BODY, files, bugIssues });
  for (const p of problems) console.error(`::error::${p}`);
  process.exit(problems.length ? 1 : 0);
}
