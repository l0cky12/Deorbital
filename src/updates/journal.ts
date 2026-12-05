import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";

// Dependency-free, like exec.ts: the boot guard reads and writes the journal before the app's own code is trusted.

export const JOURNAL_FILE = "update-journal.json";

export type StepState = "pending" | "running" | "done" | "skipped" | "failed";
export type JournalStep = { id: string; label: string; state: StepState; note?: string };

/**
 * One update, written to the data dir at every step so it outlives the restart it causes. The page polls it, the new process
 * settles it after the restart, and the boot guard reads it to put the old version back when the new one never came up.
 * "restarting" is the stretch between the old process asking to be stopped and the new one answering a health check.
 */
export type Journal = {
  tag: string;
  fromVersion: string;
  toVersion: string;
  /** The commit this checkout was on when the update began, and the commit of the release. Empty or null until the steps that learn them have run. */
  from: string;
  to: string | null;
  startedAt: number;
  finishedAt: number | null;
  restartedAt: number | null;
  outcome: "running" | "restarting" | "succeeded" | "failed";
  /** The id of the step that is running now, or ran last. */
  step: string | null;
  failedStep: string | null;
  message: string | null;
  /** The database backup taken just before the restart, for a person to restore if the new version changed the database and the old one will not start. */
  dbSnapshot: string | null;
  /** True when the failed update had already changed the checkout and the old commit and node_modules were put back. */
  rolledBack: boolean;
  steps: JournalStep[];
  /** The last lines of output from the steps, for the person who has to work out why one failed. */
  log: string[];
  /** Things to tell the person after a good update, such as reopening the desktop window. */
  notices: string[];
};

const OUTCOMES: readonly string[] = ["running", "restarting", "succeeded", "failed"];

/** The journal in `dataDir`, or null when there is none or it is not one this code wrote. */
export function readJournal(dataDir: string): Journal | null {
  try {
    const found: Partial<Journal> | null = JSON.parse(readFileSync(join(dataDir, JOURNAL_FILE), "utf8"));
    if (found && typeof found === "object" && OUTCOMES.includes(found.outcome ?? "") && typeof found.from === "string" && Array.isArray(found.steps)) return found as Journal;
  } catch {}
  return null;
}

/** Records that the step `id` is where the update failed. */
export function failStep(journal: Journal, id: string | null): void {
  const step = journal.steps.find((s) => s.id === id);
  if (step) step.state = "failed";
  journal.failedStep = id;
}

/** Replaces the journal in one rename, so a reader never sees half of it, and flushes it first so a power cut cannot leave the new name on an empty file. */
export function writeJournal(dataDir: string, journal: Journal): void {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, JOURNAL_FILE);
  const fd = openSync(`${file}.tmp`, "w");
  try {
    writeSync(fd, JSON.stringify(journal));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(`${file}.tmp`, file);
}
