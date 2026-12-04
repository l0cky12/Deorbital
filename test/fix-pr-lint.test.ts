import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFixPr, closedIssues, isFix, noTestReason, type FixPr } from "../scripts/fix-pr-lint.ts";

const pr = (over: Partial<FixPr>): FixPr => ({ title: "fix(backup): stop waits", body: "Fixes #1\n\n## Why\n\nx\n", files: ["src/db/backup.ts", "test/backup.test.ts"], bugIssues: [], ...over });

test("a fix that changes a file under test/ passes", () => {
  assert.deepEqual(checkFixPr(pr({})), []);
});

test("a fix that changes no test fails", () => {
  const problems = checkFixPr(pr({ files: ["src/db/backup.ts"] }));
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /No test: <reason>/);
});

test("a fix that only edits docs fails", () => {
  assert.equal(checkFixPr(pr({ files: ["README.md", "docs/job-states.md"] })).length, 1);
});

test("a file only named like a test does not count", () => {
  assert.equal(checkFixPr(pr({ files: ["src/test/helper.ts", "scripts/test-helper.ts", "desktop/test/x.rs"] })).length, 1);
});

test("the fix title forms: fix:, fix(scope):, fix!:, any case", () => {
  for (const title of ["fix: a", "fix(web): a", "fix!: a", "Fix(web): a", "  fix(a/b): a"]) {
    assert.equal(isFix(pr({ title })), true, title);
  }
});

test("a title that only mentions fix is not a fix", () => {
  for (const title of ["feat(web): fix the layout too", "feat: prefix(a): b", "fixture(web): add one", "docs: how we fix bugs"]) {
    assert.equal(isFix(pr({ title })), false, title);
  }
});

test("a feature that mentions fix in its body needs no test", () => {
  const body = "Refs #5\n\n## Why\n\nThis also fixes #9 in passing and is a fix for nothing.\n";
  assert.deepEqual(checkFixPr(pr({ title: "feat(web): add a card", body, files: ["src/web/chat.html"] })), []);
});

test("closing an issue labelled bug makes a PR a fix, whatever its title", () => {
  const p = pr({ title: "feat(queue): run queued jobs", body: "Fixes #81\n", files: ["src/queue/worker.ts"], bugIssues: [81] });
  assert.equal(isFix(p), true);
  assert.equal(checkFixPr(p).length, 1);
  assert.deepEqual(checkFixPr({ ...p, files: [...p.files, "test/queue.test.ts"] }), []);
});

test("closing an issue without the bug label is not a fix", () => {
  assert.deepEqual(checkFixPr(pr({ title: "feat(queue): run jobs", files: ["src/queue/worker.ts"], bugIssues: [] })), []);
});

test("closedIssues reads a closing line and ignores the same words in a sentence", () => {
  assert.deepEqual(closedIssues("Fixes #12\n\n## Why\n"), [12]);
  assert.deepEqual(closedIssues("Closes #3\nresolved: #4\nfixed #5\n"), [3, 4, 5]);
  assert.deepEqual(closedIssues("Refs #12\n\nThis fixes #9 in passing.\nSee also Fixes #10 above.\n"), []);
  assert.deepEqual(closedIssues("No issue\n"), []);
});

test("No test: with a reason lets a fix through, with an empty reason it fails", () => {
  const body = (line: string) => `Refs #7\n\n${line}\n\n## Why\n\nx\n`;
  assert.deepEqual(checkFixPr(pr({ files: ["README.md"], body: body("No test: the page was removed") })), []);
  const empty = checkFixPr(pr({ files: ["README.md"], body: body("No test:") }));
  assert.equal(empty.length, 1);
  assert.match(empty[0]!, /needs a reason/);
  assert.equal(checkFixPr(pr({ files: ["README.md"], body: body("No test:    ") })).length, 1);
});

test("an empty No test: fails even when the PR changes a test", () => {
  assert.equal(checkFixPr(pr({ body: "Fixes #1\n\nNo test:\n" })).length, 1);
});

test("noTestReason reads the line, and finds none in prose", () => {
  assert.equal(noTestReason("x\nNo test: removed feature\ny"), "removed feature");
  assert.equal(noTestReason("There is no test: yet\n"), undefined);
  assert.equal(noTestReason(""), undefined);
});

test("a body the web editor saved with CRLF line endings reads the same", () => {
  assert.deepEqual(closedIssues("Fixes #12\r\n\r\n## Why\r\n"), [12]);
  assert.equal(noTestReason("Refs #1\r\nNo test: removed feature\r\n"), "removed feature");
  assert.equal(noTestReason("Refs #1\r\nNo test:\r\n"), "");
});
