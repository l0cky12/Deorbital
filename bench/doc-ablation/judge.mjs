// node judge.mjs <rid>  -> adds judge points to grade.json. Sees the task text, the rubric and the diff. Nothing else.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const rid = process.argv[2];
const key = JSON.parse(readFileSync("/tmp/eval/key.json", "utf8")).find((j) => j.rid === rid);
const run = `/tmp/eval/runs/${rid}`;
const task = readFileSync(`/tmp/eval/prompts/${key.task}.txt`, "utf8");
let patch = readFileSync(`${run}/patch.diff`, "utf8");
if (patch.length > 70000) patch = patch.slice(0, 70000) + "\n[diff truncated]\n";
const RUBRIC = key.task === "U" ? [
  ["scope", "Does exactly what the request asks. Nothing downloads or installs. No extra endpoints, settings or features."],
  ["correctness", "Reading the code, the interface in the request is met and the behaviour is right (compare rules, cache window, https-only link, error handling, 404 when not wired, behind sign-in)."],
  ["page_conventions", "The new markup and CSS follow this repo's own conventions: its colour variables, existing classes and patterns, no hard-coded values, no inline styles, matching the look of other items that wait on the person."],
  ["tests", "Tests were added that would fail if the behaviour broke, and they are not trivial."],
  ["churn_and_docs", "No unrelated changes. Anything a person reading the repo would need to learn about the new environment variable is written where this repo keeps such things."],
] : [
  ["root_cause", "Fixes the cause: no backup starts after stop(), and stop() waits for one already running."],
  ["robustness", "stop() can be called twice or when idle, never rejects because a backup failed, and callers that ignore the promise still work."],
  ["minimal_and_in_style", "The change is small, in the style of the file, with no new races and no needless machinery."],
  ["regression_test", "A regression test was added that would fail without the fix, and the existing tests were updated where the signature changed."],
  ["churn", "No unrelated changes."],
];
const prompt = `You are grading a code change. You see the request the engineer was given and the diff they produced. Grade only what the diff shows.

Score each criterion 0, 1, 2 or 3 (0 absent or wrong, 1 weak, 2 good, 3 excellent). Be strict: 3 means you would merge it as is.
Reply with one JSON object and nothing else: {"scores":{"<criterion>":<0-3>,...},"reasons":{"<criterion>":"<one sentence>",...}}

Criteria:
${RUBRIC.map(([n, d]) => `- ${n}: ${d}`).join("\n")}

=== REQUEST ===
${task}
=== DIFF ===
${patch}
`;
mkdirSync("/tmp/eval/judge-wd", { recursive: true });
writeFileSync(`${run}/judge-prompt.txt`, prompt);
const out = `${run}/judge-out.txt`;
const r = spawnSync("codex", ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral", "-c", "model_reasoning_effort=medium", "--output-last-message", out, "-"], { cwd: "/tmp/eval/judge-wd", input: prompt, encoding: "utf8", timeout: 600000 });
let parsed;
try { parsed = JSON.parse(readFileSync(out, "utf8").replace(/^```json\s*|```\s*$/g, "").trim()); } catch (e) { parsed = null; }
const grade = JSON.parse(readFileSync(`${run}/grade.json`, "utf8"));
if (!parsed) { grade.notes.judge = "no parseable judge answer: " + (r.stderr || "").slice(-300); grade.points.judge = null; }
else {
  const names = RUBRIC.map(([n]) => n);
  const sum = names.reduce((s, n) => s + Math.max(0, Math.min(3, Number(parsed.scores[n] ?? 0))), 0);
  grade.points.judge = sum; // 5 criteria x 3 = 15
  grade.notes.judge = parsed;
}
writeFileSync(`${run}/grade.json`, JSON.stringify(grade, null, 1));
console.log(rid, "judge", grade.points.judge);
