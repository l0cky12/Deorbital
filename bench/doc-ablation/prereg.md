# Pre-registration (written before any replicate ran)

Question: which of the remaining agent-facing text files earn their place?

Arms, per task (arms differ only in these files; code, tests and lints are identical):
- A: AGENTS.md + .cursor/skills/verify-deorbital (SKILL.md, features/, scripts) + DESIGN.md + PRODUCT.md + docs/*.md + bench README
- B: AGENTS.md first line only + the task's domain docs (task U: DESIGN.md, PRODUCT.md. task L: docs/job-states.md, the nearest page, which is a control: no page covers backups)
- C: AGENTS.md first line only. No skills, no extra docs. README.md and .github templates are in every arm.

Tasks (each is a real merged change, reverted, with the PR's tests held out as hidden probes):
- U: #290 "New version available" notice in Settings. UI feature with a written interface.
- L: #238 backup stop() fix (issue #162). Logic fix, no doc covers it.

Replicates: 3 fresh isolated runs per task and arm, model claude-sonnet-5-5, same prompt, one repo copy each. 18 runs.

Score: 0 to 100 per run, from hidden probe tests, a render probe (U), typecheck, the full test suite, and a blinded
judge (a different model family) reading only the diff. Weights are in grade.mjs, fixed before the runs.

Prune rule, fixed now:
1. Per task, the arm score is the median of its 3 replicates.
2. A text set is kept only if the arm that has it beats the arm without it by at least 2 points (median):
   - A over B decides the skill, features/, and the docs outside the task's domain.
   - B over C decides the domain docs.
3. A tie, or any lead under 2 points, deletes the text. A negative lead (the text hurt) deletes it.
4. A file opened in none of the replicates of the arms that contain it is deleted whatever the scores say.
5. A text set is kept only if it passes rule 2 on a task in its own domain. Passing on the other task does not count.
6. If every arm scores 100 in all replicates, no text can pass rule 2. Cost, turns and tool calls are then reported
   but do not rescue any text.
7. Failure modes that recur in 2 or more runs become a lint or a test, not prose.
Any run that errors, times out, or whose transcript shows it read the task's solution (git history, gh, web) is
void and rerun once from a fresh copy; a second void counts as score 0.
