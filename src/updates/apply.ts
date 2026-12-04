import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compareVersions } from "./updates.ts";

/** A reason the update did not happen, written for the person reading Settings. */
export class UpdateRefused extends Error {}

export type Run = { code: number; stdout: string; stderr: string };
/** Runs one program without a shell and never rejects: a program that cannot start answers with code 127. */
export type Exec = (file: string, args: string[], options: { cwd: string; timeoutMs: number }) => Promise<Run>;

export const exec: Exec = (file, args, { cwd, timeoutMs }) =>
  new Promise((resolve) => {
    execFile(file, args, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : 127;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) || (err?.message ?? "") });
    });
  });

const GIT_MS = 60_000;
const FETCH_MS = 180_000;
const NPM_MS = 10 * 60_000;
/** Where npm ci builds the new node_modules, away from the one the running server uses. Each attempt gets its own folder. */
const STAGE = "node_modules.update-new-";
/** Where the old node_modules waits for the two renames that swap in the new one. */
const ASIDE = "node_modules.update-old";

/** The last line that says what went wrong. npm ends with a pointer to its log file, which is a path on this machine and no reason. */
const lastLine = (text: string): string =>
  text.split("\n").map((l) => l.trim()).filter((l) => l && !/complete log of this run/i.test(l)).at(-1)?.slice(0, 300) ?? "no details";

/**
 * Brings the checkout in `root` to the release `tag`: a fast-forward of main to a commit that origin's main contains, whose
 * package.json names the same version. npm ci runs first, in a side folder built from the tag's own package.json, lock file and
 * .npmrc, so a failed install changes nothing. Only then does main fast-forward and the finished node_modules swap in. If that
 * fails, main goes back to where it was, unless someone else has moved it since. It does not restart anything.
 */
export async function applyUpdate({ root, tag, run = exec }: { root: string; tag: string; run?: Exec }): Promise<{ from: string; to: string }> {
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

  const top = await git(["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(root)) throw new UpdateRefused("this folder is not a git checkout of its own, so it cannot be updated");
  const onMain = async (): Promise<boolean> => (await git(["symbolic-ref", "--short", "HEAD"])).stdout.trim() === "main";
  if (!(await onMain())) throw new UpdateRefused("this checkout is not on the main branch");
  if (await dirty()) throw new UpdateRefused("this checkout has changes that are not committed, so it was left alone");

  const modules = join(root, "node_modules");
  const aside = join(root, ASIDE);
  if (existsSync(aside) && !existsSync(modules)) throw new UpdateRefused(`node_modules is missing and ${ASIDE} holds the copy from an earlier update: rename it back to node_modules`);
  await rm(aside, { recursive: true, force: true });

  const from = await read(["rev-parse", "HEAD"], "could not read the current commit");
  const fetched = await git(["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main", `refs/tags/${tag}:refs/tags/${tag}`], FETCH_MS);
  if (fetched.code !== 0) throw new UpdateRefused(`could not fetch ${tag} from origin: ${lastLine(fetched.stderr)}`);
  const to = await read(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`], `${tag} is not a commit`);

  const manifest = await show(["show", `${to}:package.json`], `${tag} has no package.json`);
  let parsed: { version?: unknown; workspaces?: unknown };
  try {
    parsed = JSON.parse(manifest);
    if (typeof parsed.version !== "string" || compareVersions(parsed.version, tag) !== 0) throw new Error("version differs");
  } catch {
    throw new UpdateRefused(`${tag} does not carry version ${tag.replace(/^v/, "")} in its package.json, so it was not installed`);
  }
  if (parsed.workspaces !== undefined) throw new UpdateRefused(`${tag} uses npm workspaces, which cannot be installed from Settings. Update by hand`);
  const npmrc = await git(["show", `${to}:.npmrc`]);
  const lock = await show(["show", `${to}:package-lock.json`], `${tag} has no package-lock.json`);

  if ((await git(["merge-base", "--is-ancestor", to, "refs/remotes/origin/main"])).code !== 0) throw new UpdateRefused(`${tag} is not part of origin's main branch`);
  if ((await git(["merge-base", "--is-ancestor", from, to])).code !== 0) throw new UpdateRefused(`${tag} is not a fast-forward of this checkout, so it was left alone`);

  const undo = async (reason: string): Promise<UpdateRefused> => {
    const at = (await git(["rev-parse", "HEAD"])).stdout.trim();
    if (at === from) return new UpdateRefused(reason);
    if (at !== to) return new UpdateRefused(`${reason}. main is now at ${at.slice(0, 7)} and not at ${tag}, so it was not rewound`);
    const back = await git(["reset", "--hard", from]);
    return new UpdateRefused(back.code === 0 ? reason : `${reason}. Putting main back also failed (${lastLine(back.stderr)}), so check this checkout before restarting`);
  };

  let stage: string | undefined;
  try {
    stage = await mkdtemp(join(root, STAGE));
    await writeFile(join(stage, "package.json"), manifest);
    await writeFile(join(stage, "package-lock.json"), lock);
    if (npmrc.code === 0) await writeFile(join(stage, ".npmrc"), npmrc.stdout);
    const install = await run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: stage, timeoutMs: NPM_MS });
    if (install.code !== 0) throw new UpdateRefused(`npm ci failed: ${lastLine(install.stderr)}`);
    await mkdir(join(stage, "node_modules"), { recursive: true });

    if ((await read(["rev-parse", "HEAD"], "could not read the current commit")) !== from || !(await onMain()) || (await dirty())) {
      throw new UpdateRefused("this checkout changed while the update was installing, so it was left alone");
    }
    const merged = await git(["merge", "--ff-only", "--no-overwrite-ignore", to]);
    if (merged.code !== 0) throw await undo(`git could not fast-forward to ${tag}: ${lastLine(merged.stderr)}`);

    try {
      if ((await read(["rev-parse", "HEAD"], "could not read the new commit")) !== to) throw new Error(`HEAD is not ${tag} after the merge`);
      const hadModules = existsSync(modules);
      if (hadModules) await rename(modules, aside);
      try {
        await rename(join(stage, "node_modules"), modules);
      } catch (err) {
        if (hadModules) await rename(aside, modules);
        throw err;
      }
    } catch (err) {
      throw await undo(`the new version could not be put in place: ${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
  await rm(aside, { recursive: true, force: true }).catch(() => {});
  return { from, to };
}
