import { spawn } from "node:child_process";

/** How long a CLI told to stop by `signal` has before it is killed outright. */
const KILL_AFTER_MS = 5000;

/**
 * Run a CLI to completion with `stdin` as its input. Resolves with stdout, rejects with the CLI's own
 * stderr on a non-zero exit. The prompt travels on stdin, so it never shows up in a process listing.
 * When `signal` aborts, the CLI gets SIGTERM, then SIGKILL if it is still running after 5 seconds, and the promise
 * rejects only once it has exited.
 */
export function runProcess(
  command: string,
  args: string[],
  opts: { stdin?: string; cwd?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: opts.cwd, signal: opts.signal, env: opts.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let aborted: Error | undefined;
    let killer: NodeJS.Timeout | undefined;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.on("error", () => {}); // the CLI may exit before reading all input; its exit code says why
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.name !== "AbortError") return reject(err.code === "ENOENT" ? new Error(`"${command}" was not found. Is it installed and on PATH?`) : err);
      aborted = err;
      killer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
    });
    child.on("close", (code) => {
      clearTimeout(killer);
      if (aborted) reject(aborted);
      else if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} exited with code ${code}: ${stderr.trim().slice(-500)}`));
    });
    child.stdin.end(opts.stdin ?? "");
  });
}
