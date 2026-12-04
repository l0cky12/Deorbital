import assert from "node:assert/strict";
import { test } from "node:test";
import { countOtherVoices, evaluate, parseChecks, parseThreads } from "../scripts/pr-ready.ts";

const run = (name: string, status: string, conclusion: string | null) => ({ __typename: "CheckRun", name, status, conclusion });
const reply = (...threads: { resolved: boolean; author: string | null }[]) => ({
  data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: threads.map((t, i) => ({ isResolved: t.resolved, comments: { nodes: [{ url: `https://x/${i}`, author: t.author ? { login: t.author } : null }] } })) } } } },
});

test("check runs and commit statuses map to pass, pending or fail", () => {
  const checks = parseChecks([
    run("test", "COMPLETED", "SUCCESS"),
    run("body", "COMPLETED", "SKIPPED"),
    run("desktop", "IN_PROGRESS", null),
    run("lint", "COMPLETED", "FAILURE"),
    run("cancelled", "COMPLETED", "CANCELLED"),
    { __typename: "StatusContext", context: "legacy", state: "PENDING" },
    { __typename: "StatusContext", context: "old", state: "ERROR" },
  ]);
  assert.deepEqual(checks.map((c) => c.state), ["pass", "pass", "pending", "fail", "fail", "pending", "fail"]);
  assert.deepEqual(parseChecks(undefined), []);
});

test("a thread is open until it is resolved or the author spoke last", () => {
  const threads = parseThreads(reply({ resolved: true, author: "bot" }, { resolved: false, author: "bot" }, { resolved: false, author: "me" }, { resolved: false, author: null }));
  assert.deepEqual(evaluate([{ name: "t", state: "pass" }], threads, "me"), ["Review thread waiting for the author: https://x/1", "Review thread waiting for the author: https://x/3"]);
  assert.throws(() => parseThreads({ errors: [] }), /reviewThreads/);
  const more = reply({ resolved: true, author: "bot" });
  more.data.repository.pullRequest.reviewThreads.pageInfo = { hasNextPage: true };
  assert.throws(() => parseThreads(more), /more than 100/);
});

test("a PR with green checks and no waiting threads is ready", () => {
  assert.deepEqual(evaluate([{ name: "t", state: "pass" }], [], "me"), []);
});

test("each way of not being ready is named", () => {
  assert.match(evaluate([], [], "me")[0]!, /No checks/);
  assert.deepEqual(evaluate([{ name: "ci", state: "fail" }, { name: "body", state: "pending" }], [], "me"), ["Check failed: ci", "Check still running: body"]);
});

test("a rerun replaces the earlier run of the same check, and the same name in another workflow stays separate", () => {
  const at = (name: string, workflowName: string, conclusion: string, startedAt: string) => ({ ...run(name, "COMPLETED", conclusion), workflowName, startedAt });
  const checks = parseChecks([at("body", "PR body", "SUCCESS", "2026-12-04T19:51:36Z"), at("body", "PR body", "FAILURE", "2026-12-04T19:50:20Z"), at("body", "Other", "FAILURE", "2026-12-04T19:50:20Z")]);
  assert.deepEqual(checks, [{ name: "body", state: "pass" }, { name: "body", state: "fail" }]);
});

test("only people other than the author count as reviewers", () => {
  const pr = { author: { login: "me" }, reviews: [{ author: { login: "me" } }], comments: [{ author: { login: "me" } }, { author: {} }] };
  assert.equal(countOtherVoices(pr), 0);
  assert.equal(countOtherVoices({ ...pr, reviews: [...pr.reviews, { author: { login: "openbot" } }] }), 1);
});
