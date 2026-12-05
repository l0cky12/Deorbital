import { rm } from "node:fs/promises";
import { join } from "node:path";
import { exec, type Exec } from "./exec.ts";
import { failStep, readJournal, writeJournal } from "./journal.ts";
import { ASIDE, rollBack } from "./rollback.ts";

/** How long the new process gets to answer a health check, and how long the boot guard waits for that before it puts the old version back. */
export const HEALTH_TIMEOUT_MS = 60_000;
export const GUARD_TIMEOUT_MS = 2 * HEALTH_TIMEOUT_MS;

export type ConfirmDeps = {
  dataDir: string;
  root: string;
  /** The version this process runs, read from package.json when it started. */
  appVersion: string;
  /** Asks this process's own web server whether it answers. Never rejects. */
  probe: () => Promise<boolean>;
  /** Stops the process so the service manager starts whatever is on disk: after a rollback, the old version. */
  restart: () => void;
  run?: Exec;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
};

/** What to do if the old version will not start because the new one changed the database. Empty when no backup was taken. */
export const snapshotHint = (journal: { dbSnapshot: string | null }): string =>
  journal.dbSnapshot ? `If the old version will not start because the new one changed the database, stop the service and restore the backup taken before the update: npm run restore -- ${journal.dbSnapshot}` : "";

/**
 * Runs in the process an update started. If the journal says an update is waiting for a restart, this checks that the process runs
 * the version the update installed and that its web server answers within the timeout. Then the update is done and the old
 * node_modules goes. If not, the old commit and node_modules are put back and the process stops, so systemd starts the old version.
 */
export async function confirmUpdate({ dataDir, root, appVersion, probe, restart, run = exec, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timeoutMs = HEALTH_TIMEOUT_MS }: ConfirmDeps): Promise<void> {
  const journal = readJournal(dataDir);
  if (!journal || journal.outcome !== "restarting") return;
  const entry = journal.steps.find((s) => s.id === "confirm");
  if (entry) entry.state = "running";
  journal.step = "confirm";
  writeJournal(dataDir, journal);

  let problem: string | null = null;
  if (appVersion !== journal.toVersion) {
    problem = `the server came back on ${appVersion}, not on ${journal.toVersion}`;
  } else {
    const started = now();
    while (!(await probe())) {
      if (now() - started >= timeoutMs) {
        problem = `the new version did not answer a health check within ${Math.round(timeoutMs / 1000)} seconds`;
        break;
      }
      await sleep(500);
    }
  }

  journal.finishedAt = now();
  if (problem === null) {
    if (entry) entry.state = "done";
    journal.outcome = "succeeded";
    writeJournal(dataDir, journal);
    await rm(join(root, ASIDE), { recursive: true, force: true }).catch(() => {});
    return;
  }
  const back = await rollBack({ root, from: journal.from, to: journal.to, run });
  journal.outcome = "failed";
  failStep(journal, "confirm");
  journal.rolledBack = back.changed;
  journal.message = [problem, back.warning, snapshotHint(journal)].filter(Boolean).join(". ");
  writeJournal(dataDir, journal);
  restart();
}

/**
 * A journal still "running" when a process starts belongs to a process that died in the middle of the update. It is marked failed so
 * Settings shows it and the next update can start. The checkout is left as it is: the boot guard puts it back, when the service has it.
 */
export function settleInterrupted(dataDir: string, now: () => number = Date.now): void {
  const journal = readJournal(dataDir);
  if (!journal || journal.outcome !== "running") return;
  journal.outcome = "failed";
  failStep(journal, journal.step);
  journal.finishedAt = now();
  journal.message = "the server stopped while the update was running, so it did not finish. Check this checkout, or run the update again";
  writeJournal(dataDir, journal);
}
