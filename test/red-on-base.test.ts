import assert from "node:assert/strict";
import { test } from "node:test";
import { changedTests, checkRedOnBase, isRealFailure, noRedTestReason, type Failure, type RedCheck } from "../scripts/red-on-base.ts";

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

// Shapes node:test gives a `test:fail` event for each kind of failure, as printed by a probe reporter on Node 24.
const fail = (type: string, failureType: string, cause?: { code?: string }, todo?: string): Failure => ({ details: { type, error: { failureType, cause } }, todo });

test("only a test case that ran and failed counts as red on the base", () => {
  assert.equal(isRealFailure(fail("test", "testCodeFailure", { code: "ERR_ASSERTION" })), true, "an assertion");
  assert.equal(isRealFailure(fail("test", "testCodeFailure", {})), true, "a thrown error, or a locator that never found its element");
  assert.equal(isRealFailure(fail("test", "testCodeFailure", undefined)), false, "a file that did not load");
  assert.equal(isRealFailure(fail("test", "testCodeFailure", { code: "ERR_MODULE_NOT_FOUND" })), false, "an import the base lacks");
  assert.equal(isRealFailure(fail("test", "testTimeoutFailure", undefined)), false, "a timeout");
  assert.equal(isRealFailure(fail("test", "cancelledByParent", undefined)), false, "a test a failed hook never ran");
  assert.equal(isRealFailure(fail("suite", "hookFailed", {})), false, "a failed hook");
  assert.equal(isRealFailure(fail("suite", "subtestsFailed", undefined)), false, "a suite whose test failed");
  assert.equal(isRealFailure(fail("test", "testCodeFailure", { code: "ERR_ASSERTION" }, "known bug")), false, "a todo");
});
