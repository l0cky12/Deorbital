// Proves a PR's tests test its change: when the PR changes src/, at least one test file it adds or changes must fail
// against the base branch's code. The base's files are copied to a temp folder, the PR's test/ is laid on top, and the
// changed test files run there. Only a test case that ran and failed counts: a file that does not load, a timeout, a failed
// hook, a todo or a skipped test proves nothing about the change. A body line "No red test: <reason>" opts out.
// CI: node scripts/red-on-base.ts --base <sha> (PR_BODY in the environment). Locally, name test files to run only those:
// node scripts/red-on-base.ts --base origin/main test/journeys/connect.test.ts
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Test files a `git diff --name-status` adds, changes or renames to. Deleted files cannot run. */
export function changedTests(nameStatus: string): string[] {
  return nameStatus
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([status]) => status && !status.startsWith("D"))
    .map((cols) => cols.at(-1)!)
    .filter((path) => path.startsWith("test/") && path.endsWith(".test.ts"));
}

/** The parts of a node:test `test:fail` event that say what failed. */
type Failure = {
  name?: string;
  details?: { type?: string; error?: { failureType?: string; cause?: unknown } };
  todo?: string | boolean;
  skip?: string | boolean;
};

/**
 * True when a test case ran and its own code failed: its cause is the error it threw. Not a suite, a file that did not load
 * (its cause is the string "test failed"), a timeout, a hook, a todo, a skipped test, or a module the base lacks.
 */
function isRealFailure(f: Failure): boolean {
  const error = f.details?.error;
  return (
    f.details?.type === "test" &&
    (f.todo === undefined || f.todo === false) &&
    (f.skip === undefined || f.skip === false) &&
    error?.failureType === "testCodeFailure" &&
    typeof error.cause === "object" &&
    error.cause !== null &&
    (error.cause as { code?: unknown }).code !== "ERR_MODULE_NOT_FOUND" &&
    (error.cause as { code?: unknown }).code !== "MODULE_NOT_FOUND"
  );
}

/** A node:test reporter: one JSON line per real failure. runOnBase passes this file to --test-reporter; test/red-on-base.test.ts runs it on real files. */
export default async function* realFailures(source: AsyncIterable<{ type: string; data: Failure }>) {
  for await (const event of source) {
    if (event.type === "test:fail" && isRealFailure(event.data)) yield JSON.stringify({ name: event.data.name }) + "\n";
  }
}

/** The reason on a "No red test: <reason>" line, or undefined when the body has none. */
export function noRedTestReason(body: string): string | undefined {
  const m = /^No red test:(.*)$/im.exec(body);
  return m ? m[1]!.trim() : undefined;
}

export type RedCheck = {
  /** Every path the PR changes. */
  changed: string[];
  body: string;
  /** The test files that ran against the base, and whether any test in them failed. Undefined when nothing ran. */
  onBase?: { files: string[]; failed: boolean };
};

/** What is wrong with the PR, or an empty list. */
export function checkRedOnBase(pr: RedCheck): string[] {
  if (!pr.changed.some((f) => f.startsWith("src/"))) return [];
  const reason = noRedTestReason(pr.body);
  if (reason === "") return [`"No red test:" needs a reason after it, for example "No red test: renames a variable, behaviour is unchanged".`];
  if (reason !== undefined) return [];
  if (!pr.onBase || pr.onBase.files.length === 0) {
    return [`This PR changes src/ but adds or changes no test file. Add a test that fails without the change, or put a line "No red test: <reason>" in the body.`];
  }
  if (pr.onBase.failed) return [];
  return [
    `Every test this PR adds or changes also passes on the base branch's code (${pr.onBase.files.join(", ")}), so none of them shows the change works. ` +
      `Make one fail without the change, or put a line "No red test: <reason>" in the body.`,
  ];
}

const ROOT = join(import.meta.dirname, "..");
const git = (args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

/** Runs `files` from the PR's test/ against the base's code, and says whether any test case ran and failed there. */
function runOnBase(base: string, files: string[]): boolean {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-red-on-base-"));
  try {
    const tar = join(dir, ".base.tar");
    git(["archive", "--output", tar, base]);
    execFileSync("tar", ["-xf", tar, "-C", dir]);
    git(["archive", "--output", tar, "HEAD", "test"]);
    execFileSync("tar", ["-xf", tar, "-C", dir]);
    rmSync(tar);
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    console.log(`Running against ${base}: ${files.join(", ")}`);
    const failures = join(dir, ".real-failures.jsonl");
    const reporters = ["--test-reporter=spec", "--test-reporter-destination=stdout", `--test-reporter=${import.meta.filename}`, `--test-reporter-destination=${failures}`];
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--test", ...reporters, ...files], {
      cwd: dir,
      stdio: "inherit",
      timeout: 15 * 60 * 1000,
      killSignal: "SIGKILL",
      env: { ...process.env, NODE_TEST_CONTEXT: undefined }, // inside a test run, node --test would report to the parent, not to these reporters
    });
    return existsSync(failures) && readFileSync(failures, "utf8").trim() !== "";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--base");
  const base = at >= 0 ? args[at + 1] : undefined;
  if (!base) {
    console.error("Usage: node scripts/red-on-base.ts --base <ref> [test files...]");
    process.exit(2);
  }
  git(["rev-parse", "--verify", `${base}^{commit}`]);
  const named = args.filter((_, i) => i !== at && i !== at + 1);
  if (named.length) {
    const failed = runOnBase(base, named);
    console.log(failed ? `Red on base: at least one test fails on ${base}.` : `No test case failed on ${base}. A file that did not load, a timeout or a todo does not count.`);
    process.exit(failed ? 0 : 1);
  }
  // --no-renames: a file moved out of src/ shows as a deletion under src/, so it still counts.
  const changed = git(["diff", "--no-renames", "--name-only", `${base}...HEAD`]).split("\n").filter(Boolean);
  const body = process.env.PR_BODY ?? "";
  const files = changedTests(git(["diff", "--no-renames", "--name-status", `${base}...HEAD`]));
  const needsRun = changed.some((f) => f.startsWith("src/")) && noRedTestReason(body) === undefined && files.length > 0;
  const onBase = needsRun ? { files, failed: runOnBase(base, files) } : undefined;
  const problems = checkRedOnBase({ changed, body, onBase });
  for (const p of problems) console.error(`::error::${p}`);
  if (!problems.length) console.log(onBase ? "Red on base: at least one changed test fails on the base's code." : "Nothing to run: no change under src/, or the body says why not.");
  process.exit(problems.length ? 1 : 0);
}
