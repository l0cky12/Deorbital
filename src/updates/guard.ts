import { resolve } from "node:path";
import { GUARD_TIMEOUT_MS, snapshotHint } from "./confirm.ts";
import { exec, type Exec } from "./exec.ts";
import { failStep, readJournal, writeJournal } from "./journal.ts";
import { rollBack } from "./rollback.ts";

// Run by systemd before every start of the server, as ExecStartPre=/usr/bin/node src/updates/guard.ts (see the README). It uses only
// node: built-ins and files in this folder that do the same, because it must work when the new version's node_modules or code is
// what is broken. It always exits 0, so a problem in the guard never keeps the server from starting.

/**
 * Puts the old version back when the last update never finished: one still "running" means the process died in the middle of it,
 * and one still "restarting" after the timeout means the new version never answered its health check, so it crashes on boot or hangs.
 * Answers what it did, or null when there was nothing to do.
 */
export async function guard({ root, dataDir, now = Date.now, timeoutMs = GUARD_TIMEOUT_MS, run = exec }: { root: string; dataDir: string; now?: () => number; timeoutMs?: number; run?: Exec }): Promise<string | null> {
  const journal = readJournal(dataDir);
  if (!journal) return null;
  let why: string;
  if (journal.outcome === "running") why = "the server stopped in the middle of the update";
  else if (journal.outcome === "restarting" && now() - (journal.restartedAt ?? 0) >= timeoutMs) why = `${journal.toVersion} did not come up and answer within ${Math.round(timeoutMs / 1000)} seconds`;
  else return null;

  const back = await rollBack({ root, from: journal.from, to: journal.to, run });
  failStep(journal, journal.outcome === "running" ? journal.step : "confirm");
  journal.outcome = "failed";
  journal.finishedAt = now();
  journal.rolledBack = back.changed;
  journal.message = [why, back.warning, snapshotHint(journal)].filter(Boolean).join(". ");
  writeJournal(dataDir, journal);
  return [why, back.warning ?? `${journal.fromVersion} was put back`].join(". ");
}

if (import.meta.filename === process.argv[1]) {
  try {
    const said = await guard({ root: resolve(import.meta.dirname, "..", ".."), dataDir: resolve(process.env.DEORBITAL_DATA_DIR ?? "data") });
    if (said) console.log(`Deorbital update guard: ${said}`);
  } catch (err) {
    console.error(`Deorbital update guard: ${err instanceof Error ? err.message : String(err)}`);
  }
}
