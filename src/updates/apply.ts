import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { desktopChanged } from "./desktop.ts";
import { exec, lastLine, type Exec } from "./exec.ts";
import { type Journal, readJournal, writeJournal } from "./journal.ts";
import { ASIDE, rollBack } from "./rollback.ts";
import { appendLog, runSteps, type Step } from "./steps.ts";
import { compareVersions } from "./updates.ts";

/** A reason the update did not happen, written for the person reading Settings. */
export class UpdateRefused extends Error {}

const GIT_MS = 60_000;
const FETCH_MS = 180_000;
const NPM_MS = 10 * 60_000;
const TYPECHECK_MS = 5 * 60_000;
const CARGO_MS = 30 * 60_000;
/** Where npm ci builds the new node_modules, away from the one the running server uses. Each attempt gets its own folder. */
const STAGE = "node_modules.update-new-";

/** The steps Settings lists, in order. The last one runs in the process that comes up after the restart. */
const STEPS = [
  ["record", "Record the current version"],
  ["fetch", "Fetch the release"],
  ["install", "Install dependencies"],
  ["switch", "Switch to the new version"],
  ["typecheck", "Check the code"],
  ["desktop", "Rebuild the desktop app"],
  ["backup", "Back up the database"],
  ["restart", "Restart"],
  ["confirm", "Confirm the new version is healthy"],
] as const;

export type UpdateOptions = {
  root: string;
  dataDir: string;
  tag: string;
  fromVersion: string;
  /** Stops the process so the service manager starts the new version. Called once, after the journal says the update is waiting for it. */
  restart: () => void;
  run?: Exec;
  now?: () => number;
  /** Takes a consistent snapshot of the database and answers where it is. The new version may migrate the database, which the old one cannot read. */
  snapshotDb: () => Promise<string>;
  /** Whether the desktop shell is installed for this user. Without it there is nothing to rebuild. */
  desktopInstalled?: () => boolean;
};

/**
 * Brings the checkout in `root` to the release `tag` as a list of steps that each report to the update journal. It refuses, before
 * anything changes, when this is not a git checkout of its own, is not on main, has uncommitted changes, or an earlier update is
 * still waiting for its restart. Otherwise it answers at once and `finished` settles when the steps are over.
 *
 * The steps: fetch a tag that origin's main contains and whose package.json names the same version; npm ci in a side folder, built
 * from the tag's own package.json, lock file and .npmrc; fast-forward main and swap the finished node_modules in, keeping the old
 * one aside; typecheck the new code; rebuild the desktop shell if desktop/ changed beyond the version bump; then restart. After the
 * restart the new process confirms itself (confirm.ts). Any step that fails puts main and node_modules back (rollback.ts).
 */
export async function startUpdate({ root, dataDir, tag, fromVersion, restart, snapshotDb, run = exec, now = Date.now, desktopInstalled = () => existsSync(join(homedir(), ".local", "bin", "deorbital-desktop")) }: UpdateOptions): Promise<{ finished: Promise<void> }> {
  try {
    compareVersions(tag, tag);
  } catch {
    throw new UpdateRefused(`"${tag}" is not a release tag like v1.2.3`);
  }

  const git = (args: string[], timeoutMs = GIT_MS) => run("git", args, { cwd: root, timeoutMs });
  const show = async (args: string[], refusal: string): Promise<string> => {
    const r = await git(args);
    if (r.code !== 0) throw new UpdateRefused(`${refusal}: ${lastLine(r.stderr)}`);
    return r.stdout;
  };
  const read = async (args: string[], refusal: string): Promise<string> => (await show(args, refusal)).trim();
  const dirty = async (): Promise<boolean> => (await read(["status", "--porcelain", "--untracked-files=no"], "could not read the checkout state")) !== "";
  const onMain = async (): Promise<boolean> => (await git(["symbolic-ref", "--short", "HEAD"])).stdout.trim() === "main";

  const top = await git(["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(root)) throw new UpdateRefused("this folder is not a git checkout of its own, so it cannot be updated");
  if (!(await onMain())) throw new UpdateRefused("this checkout is not on the main branch");
  if (await dirty()) throw new UpdateRefused("this checkout has changes that are not committed, so it was left alone");
  if (readJournal(dataDir)?.outcome === "restarting") throw new UpdateRefused("an earlier update is still waiting for the server to come back, so this one was not started");

  const modules = join(root, "node_modules");
  const aside = join(root, ASIDE);
  if (existsSync(aside)) {
    if (!existsSync(modules)) throw new UpdateRefused(`node_modules is missing and ${ASIDE} holds the copy from an earlier update: rename it back to node_modules`);
    // After a good update it is only a copy that was not deleted. Otherwise it holds the dependencies of an update that stopped halfway, and starting over would delete them.
    if (readJournal(dataDir)?.outcome !== "succeeded") throw new UpdateRefused(`${ASIDE} holds the dependencies of an update that did not finish. If this server runs well, delete it. If not, restart the service so its guard puts the old version back (see the README)`);
    await rm(aside, { recursive: true, force: true });
  }
  for (const name of await readdir(root)) if (name.startsWith(STAGE)) await rm(join(root, name), { recursive: true, force: true });

  const journal: Journal = {
    tag,
    fromVersion,
    toVersion: tag.replace(/^v/, ""),
    from: "",
    to: null,
    startedAt: now(),
    finishedAt: null,
    restartedAt: null,
    outcome: "running",
    step: null,
    failedStep: null,
    message: null,
    dbSnapshot: null,
    rolledBack: false,
    steps: STEPS.map(([id, label]) => ({ id, label, state: "pending" })),
    log: [],
    notices: [],
  };
  const save = (j: Journal) => writeJournal(dataDir, j);
  save(journal);

  let to = "";
  let manifest = "";
  let lock = "";
  let npmrc: { code: number; stdout: string } = { code: 1, stdout: "" };
  let stage: string | undefined;

  const steps: Step[] = [
    {
      id: "record",
      run: async () => {
        journal.from = await read(["rev-parse", "HEAD"], "could not read the current commit");
      },
    },
    {
      id: "fetch",
      run: async () => {
        const fetched = await git(["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main", `refs/tags/${tag}:refs/tags/${tag}`], FETCH_MS);
        if (fetched.code !== 0) throw new UpdateRefused(`could not fetch ${tag} from origin: ${lastLine(fetched.stderr)}`);
        to = await read(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`], `${tag} is not a commit`);
        journal.to = to;

        manifest = await show(["show", `${to}:package.json`], `${tag} has no package.json`);
        let parsed: { version?: unknown; workspaces?: unknown };
        try {
          parsed = JSON.parse(manifest);
          if (typeof parsed.version !== "string" || compareVersions(parsed.version, tag) !== 0) throw new Error("version differs");
        } catch {
          throw new UpdateRefused(`${tag} does not carry version ${tag.replace(/^v/, "")} in its package.json, so it was not installed`);
        }
        if (parsed.workspaces !== undefined) throw new UpdateRefused(`${tag} uses npm workspaces, which cannot be installed from Settings. Update by hand`);
        npmrc = await git(["show", `${to}:.npmrc`]);
        lock = await show(["show", `${to}:package-lock.json`], `${tag} has no package-lock.json`);

        if ((await git(["merge-base", "--is-ancestor", to, "refs/remotes/origin/main"])).code !== 0) throw new UpdateRefused(`${tag} is not part of origin's main branch`);
        if ((await git(["merge-base", "--is-ancestor", journal.from, to])).code !== 0) throw new UpdateRefused(`${tag} is not a fast-forward of this checkout, so it was left alone`);
      },
    },
    {
      id: "install",
      run: async (log) => {
        stage = await mkdtemp(join(root, STAGE));
        await writeFile(join(stage, "package.json"), manifest);
        await writeFile(join(stage, "package-lock.json"), lock);
        if (npmrc.code === 0) await writeFile(join(stage, ".npmrc"), npmrc.stdout);
        // Dev dependencies come too, whatever NODE_ENV says: the typecheck after the switch needs TypeScript.
        const install = await run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--include=dev"], { cwd: stage, timeoutMs: NPM_MS });
        if (install.code !== 0) {
          log(install.stderr);
          throw new UpdateRefused(`npm ci failed: ${lastLine(install.stderr)}`);
        }
        await mkdir(join(stage, "node_modules"), { recursive: true });
      },
    },
    {
      id: "switch",
      run: async () => {
        if ((await read(["rev-parse", "HEAD"], "could not read the current commit")) !== journal.from || !(await onMain()) || (await dirty())) {
          throw new UpdateRefused("this checkout changed while the update was installing, so it was left alone");
        }
        const merged = await git(["merge", "--ff-only", "--no-overwrite-ignore", to]);
        if (merged.code !== 0) throw new UpdateRefused(`git could not fast-forward to ${tag}: ${lastLine(merged.stderr)}`);
        try {
          if ((await read(["rev-parse", "HEAD"], "could not read the new commit")) !== to) throw new Error(`HEAD is not ${tag} after the merge`);
          const hadModules = existsSync(modules);
          if (hadModules) await rename(modules, aside);
          try {
            await rename(join(stage!, "node_modules"), modules);
          } catch (err) {
            if (hadModules) await rename(aside, modules);
            throw err;
          }
        } catch (err) {
          throw new UpdateRefused(`the new version could not be put in place: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    },
    {
      id: "typecheck",
      run: async (log) => {
        const checked = await run("npm", ["run", "typecheck"], { cwd: root, timeoutMs: TYPECHECK_MS });
        if (checked.code !== 0) {
          log(checked.stdout);
          log(checked.stderr);
          throw new UpdateRefused(`the new version does not pass npm run typecheck`);
        }
      },
    },
    {
      id: "desktop",
      run: async (log) => {
        if (!(await desktopChanged({ root, from: journal.from, to, run }))) return { skipped: "desktop/ has only the version bump, or no change" };
        if (!desktopInstalled()) return { skipped: "the desktop app is not installed for this user" };
        const desktop = join(root, "desktop");
        if ((await run("cargo", ["--version"], { cwd: desktop, timeoutMs: GIT_MS })).code !== 0) {
          journal.notices.push("The desktop app changed in this release, but cargo is not installed here, so it was not rebuilt. Build it by hand: cargo build --release in desktop/, then ./install.sh.");
          return { skipped: "cargo is not installed" };
        }
        // The server is what matters, so a desktop shell that will not build does not undo an update that works: it is reported and left for the person to build by hand.
        const built = await run("cargo", ["build", "--release"], { cwd: desktop, timeoutMs: CARGO_MS });
        const installed = built.code === 0 ? await run("sh", ["install.sh"], { cwd: desktop, timeoutMs: GIT_MS }) : built;
        if (installed.code !== 0) {
          log(installed.stderr);
          const tail = installed.stderr.split("\n").map((l) => l.trim()).filter(Boolean).slice(-5).map((l) => l.slice(0, 300)).join("\n");
          journal.notices.push(`The desktop app changed in this release, but ${built.code === 0 ? "installing" : "building"} it failed. The old one still works. Build it by hand in desktop/. The last lines of output:\n${tail}`);
          return { skipped: "the desktop build failed" };
        }
        journal.notices.push("The desktop app was rebuilt and installed. Close its window and open it again to use the new version.");
      },
    },
    {
      id: "backup",
      run: async () => {
        try {
          journal.dbSnapshot = await snapshotDb();
        } catch (err) {
          throw new UpdateRefused(`could not back up the database before restarting: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    },
    {
      id: "restart",
      run: async () => {
        journal.outcome = "restarting";
        journal.restartedAt = now();
      },
    },
  ];

  const finished = (async () => {
    let ok = false;
    try {
      ok = await runSteps(steps, journal, save);
      if (!ok) {
        const back = await rollBack({ root, from: journal.from, to: journal.to, run });
        journal.rolledBack = back.changed;
        if (back.warning) journal.message = `${journal.message}. ${back.warning}`;
      }
    } catch (err) {
      journal.failedStep = journal.step;
      journal.message = err instanceof Error ? err.message : String(err);
      appendLog(journal, journal.message);
    }
    // Before the restart, which ends this process before anything after it can run.
    if (stage) await rm(stage, { recursive: true, force: true }).catch(() => {});
    if (ok) return restart();
    journal.outcome = "failed";
    journal.finishedAt = now();
    save(journal);
  })();
  return { finished };
}
