import { spawn } from "node:child_process";

/** How long a CLI told to stop by `signal` has before it is killed outright. */
const KILL_AFTER_MS = 5000;

/**
 * Run a CLI to completion with `stdin` as its input. Resolves with stdout, rejects with the CLI's own
 * stderr on a non-zero exit. The prompt travels on stdin, so it never shows up in a process listing.
 * When `signal` aborts, the CLI gets SIGTERM, then SIGKILL if it is still running after 5 seconds, and the promise
 * rejects once the CLI itself has exited. It does not wait for the output pipes, which a leftover child of the CLI can
 * hold open.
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
    let aborted = false;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.on("error", () => {}); // the CLI may exit before reading all input; its exit code says why
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.name !== "AbortError") return reject(err.code === "ENOENT" ? new Error(`"${command}" was not found. Is it installed and on PATH?`) : err);
      aborted = true;
      const killer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
      const exited = (): void => {
        clearTimeout(killer);
        child.stdout.destroy();
        child.stderr.destroy();
        reject(err);
      };
      if (child.exitCode !== null || child.signalCode !== null) exited();
      else child.once("exit", exited);
    });
    child.on("close", (code) => {
      if (aborted) return;
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} exited with code ${code}: ${stderr.trim().slice(-500)}`));
    });
    child.stdin.end(opts.stdin ?? "");
  });
}
