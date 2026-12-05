import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changedTests, checkRedOnBase, noRedTestReason, type RedCheck } from "../scripts/red-on-base.ts";

const pr = (over: Partial<RedCheck>): RedCheck => ({
  changed: ["src/web/chat.html", "test/journeys/chat-mid-reply.test.ts"],
  body: "Fixes #1\n\n## Why\n\nx\n",
  onBase: { files: ["test/journeys/chat-mid-reply.test.ts"], failed: true },
  ...over,
});

test("a PR whose changed test fails on the base passes", () => {
  assert.deepEqual(checkRedOnBase(pr({})), []);
});

test("a PR whose changed tests all pass on the base fails, and names them", () => {
  const problems = checkRedOnBase(pr({ onBase: { files: ["test/a.test.ts", "test/b.test.ts"], failed: false } }));
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /test\/a\.test\.ts, test\/b\.test\.ts/);
  assert.match(problems[0]!, /No red test: <reason>/);
});

test("a PR that changes src/ and no test fails", () => {
  const problems = checkRedOnBase(pr({ changed: ["src/web/chat.html"], onBase: undefined }));
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /adds or changes no test file/);
});

test("a PR that does not touch src/ needs nothing, whatever ran", () => {
  for (const changed of [["README.md"], ["test/journeys/world.ts", ".github/workflows/ci.yml"], ["desktop/src/main.rs"], ["scripts/pr-body.ts"]]) {
    assert.deepEqual(checkRedOnBase(pr({ changed, onBase: undefined })), [], changed.join(" "));
  }
});

test("a path only named like src/ does not count", () => {
  assert.deepEqual(checkRedOnBase(pr({ changed: ["desktop/src/main.rs", "docs/src/x.md"], onBase: undefined })), []);
});

test("No red test: with a reason opts out; with no reason it is a problem", () => {
  assert.deepEqual(checkRedOnBase(pr({ body: "No issue\n\nNo red test: renames a variable\n", onBase: undefined })), []);
  const empty = checkRedOnBase(pr({ body: "No issue\n\nNo red test:   \n", onBase: undefined }));
  assert.equal(empty.length, 1);
  assert.match(empty[0]!, /needs a reason/);
});

test("the opt-out must be a line of its own", () => {
  assert.equal(noRedTestReason("We wrote No red test: here inside a sentence."), undefined);
  assert.equal(noRedTestReason("x\nno red test: case does not matter\n"), "case does not matter");
});

test("changedTests keeps added, changed and renamed test files, and drops deleted ones and non-tests", () => {
  const nameStatus = [
    "A\ttest/journeys/connect.test.ts",
    "M\ttest/chat.test.ts",
    "R087\ttest/old.test.ts\ttest/new.test.ts",
    "D\ttest/gone.test.ts",
    "M\ttest/journeys/world.ts",
    "M\tsrc/web/chat.html",
    "A\tscripts/x.test.ts",
    "",
  ].join("\n");
  assert.deepEqual(changedTests(nameStatus), ["test/journeys/connect.test.ts", "test/chat.test.ts", "test/new.test.ts"]);
});


const CASES: Record<string, string> = {
  "assertion.test.mjs": `import { test } from "node:test"; import assert from "node:assert"; test("assertion", () => assert.equal(1, 2));`,
  "throws.test.mjs": `import { test } from "node:test"; test("throws", () => { throw new TypeError("boom"); });`,
  "load.test.mjs": `import "./missing.mjs";`,
  "require.test.cjs": `const { test } = require("node:test"); test("require", () => require("./missing.cjs"));`,
  "import.test.mjs": `import { test } from "node:test"; test("import", async () => { await import("./missing.mjs"); });`,
  "timeout.test.mjs": `import { test } from "node:test"; test("timeout", { timeout: 20 }, () => new Promise((r) => setTimeout(r, 1000)));`,
  "hook.test.mjs": `import { describe, before, test } from "node:test"; describe("hooked", () => { before(() => { throw new Error("hook"); }); test("never runs", () => {}); });`,
  "todo.test.mjs": `import { test } from "node:test"; import assert from "node:assert"; test("todo", { todo: "known" }, () => assert.equal(1, 2));`,
  "skip.test.mjs": `import { test } from "node:test"; import assert from "node:assert"; test("skip", (t) => { t.skip("later"); assert.equal(1, 2); });`,
  "skip-empty.test.mjs": `import { test } from "node:test"; import assert from "node:assert"; test("skip with no reason", (t) => { t.skip(""); assert.equal(1, 2); });`,
  "todo-empty.test.mjs": `import { test } from "node:test"; import assert from "node:assert"; test("todo with no reason", (t) => { t.todo(""); assert.equal(1, 2); });`,
  "odd-code.test.mjs": `import { test } from "node:test"; test("odd code", () => { throw Object.assign(new Error("x"), { code: { toString: null } }); });`,
};

test("the reporter counts only a test case that ran and failed: not a load error, missing module, timeout, hook, todo or skip", () => {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-red-reporter-"));
  try {
    for (const [file, code] of Object.entries(CASES)) writeFileSync(join(dir, file), code);
    const out = join(dir, "failures.jsonl");
    const reporter = join(import.meta.dirname, "../scripts/red-on-base.ts");
    try {
      execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--test", `--test-reporter=${reporter}`, `--test-reporter-destination=${out}`, ...Object.keys(CASES)], { cwd: dir, stdio: "ignore", env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    } catch {
      // Some cases fail on purpose, so the run exits non-zero.
    }
    const names = readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { name: string }).name);
    assert.deepEqual(names.sort(), ["assertion", "odd code", "throws"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
