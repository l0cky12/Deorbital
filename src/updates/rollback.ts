import { existsSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { exec, lastLine, type Exec } from "./exec.ts";

// Dependency-free, like exec.ts: the boot guard calls this before the app's own code is trusted.

/** Where the old node_modules waits for the two renames that swap in the new one, and then until the new version is confirmed healthy. */
export const ASIDE = "node_modules.update-old";

/**
 * Puts the checkout back as the update found it: main on `from` and the old node_modules. It does nothing for what the update
 * never changed, so it is safe to call after any failure, and twice. It only rewinds main when main is still on the update's own
 * commit, so a commit someone else made meanwhile is kept, and with --keep so an edit to a tracked file made meanwhile is never overwritten. `warning` is set when something could not be put back.
 */
export async function rollBack({ root, from, to, run = exec }: { root: string; from: string; to: string | null; run?: Exec }): Promise<{ changed: boolean; warning?: string }> {
  let changed = false;
  let backAtFrom = true;
  const warnings: string[] = [];
  if (from !== "") {
    const at = (await run("git", ["rev-parse", "HEAD"], { cwd: root, timeoutMs: 60_000 })).stdout.trim();
    if (at !== "" && at !== from) {
      backAtFrom = false;
      if (at === to) {
        const back = await run("git", ["reset", "--keep", from], { cwd: root, timeoutMs: 60_000 });
        if (back.code === 0) changed = backAtFrom = true;
        else warnings.push(`Putting main back failed (${lastLine(back.stderr)}), so check this checkout before restarting`);
      } else {
        warnings.push(`main is now at ${at.slice(0, 7)}, which is not the release's commit, so it was not rewound`);
      }
    }
  }
  // The old dependencies belong to the old commit. With main still on the new one, they would not fit it.
  const aside = join(root, ASIDE);
  if (existsSync(aside) && backAtFrom) {
    try {
      await rm(join(root, "node_modules"), { recursive: true, force: true });
      await rename(aside, join(root, "node_modules"));
      changed = true;
    } catch (err) {
      warnings.push(`the old node_modules could not be put back (${err instanceof Error ? err.message : String(err)}): rename ${ASIDE} to node_modules`);
    }
  } else if (existsSync(aside)) {
    warnings.push(`the new node_modules stays with the new commit, and ${ASIDE} keeps the old one`);
  }
  return warnings.length > 0 ? { changed, warning: warnings.join(". ") } : { changed };
}
