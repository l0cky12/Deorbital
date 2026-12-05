import type { Journal } from "./journal.ts";

/** What a step may answer besides finishing: that it had nothing to do, and why. */
export type StepResult = void | { skipped: string };
export type Step = { id: string; run: (log: (output: string) => void) => Promise<StepResult> };

const LOG_LINES = 40;
const LINE_CHARS = 300;

/** Adds output to the journal's log, keeping the last LOG_LINES lines. */
export function appendLog(journal: Journal, output: string): void {
  const lines = output.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
  journal.log = [...journal.log, ...lines.map((l) => l.slice(0, LINE_CHARS))].slice(-LOG_LINES);
}

/**
 * Runs the steps in order, recording each one in the journal as it starts and ends, and stops at the first one that throws.
 * The thrown message becomes the journal's reason. Answers whether every step ran.
 */
export async function runSteps(steps: Step[], journal: Journal, save: (journal: Journal) => void): Promise<boolean> {
  for (const step of steps) {
    const entry = journal.steps.find((s) => s.id === step.id)!;
    entry.state = "running";
    journal.step = step.id;
    save(journal);
    try {
      const result = await step.run((output) => appendLog(journal, output));
      entry.state = result ? "skipped" : "done";
      if (result) entry.note = result.skipped;
    } catch (err) {
      entry.state = "failed";
      journal.failedStep = step.id;
      journal.message = err instanceof Error ? err.message : String(err);
      save(journal);
      return false;
    }
    save(journal);
  }
  return true;
}
