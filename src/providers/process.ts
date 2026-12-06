import { spawn } from "node:child_process";

/** The command is not on this machine. Its message names the command. */
export class CommandNotFound extends Error {}

/** A CLI exited non-zero. `stdout` is what it printed first: Claude reports its own errors there as JSON. */
export class ProcessFailed extends Error {
  stdout: string;
  constructor(message: string, stdout: string) {
    super(message);
    this.stdout = stdout;
  }
}

/** How long a CLI told to stop by `signal` has before it is killed outright. */
const KILL_AFTER_MS = 5000;

/**
 * Run a CLI to completion with `stdin` as its input. Resolves with stdout, rejects with the CLI's own
 * stderr on a non-zero exit. The prompt travels on stdin, so it never shows up in a process listing.
 * When `signal` aborts, the CLI gets SIGTERM, then SIGKILL if it is still running after 5 seconds, and the promise
 * rejects once the CLI itself has exited, or at once if it already had. It does not wait for the output pipes, which a
 * leftover child of the CLI can hold open. `onStdout` gets stdout as it arrives, as well as in the result.
 */
export function runProcess(
  command: string,
  args: string[],
  opts: { stdin?: string; cwd?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv; onStdout?: (chunk: string) => void } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const { signal } = opts;
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let killer: NodeJS.Timeout | undefined;
    let settled = false;
    const settle = (done: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      signal?.removeEventListener("abort", abort);
      done();
    };
    // Our own listener, kept until the promise settles: Node's spawn drops its abort listener once the CLI exits,
    // while a leftover child of the CLI can still hold the output pipes open.
    function abort(): void {
      const stopped = (): void => {
        child.stdout.destroy();
        child.stderr.destroy();
        settle(() => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError", cause: signal?.reason })));
      };
      if (child.exitCode !== null || child.signalCode !== null) return stopped();
      child.once("exit", stopped);
      child.kill("SIGTERM");
      killer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
    }
    child.stdout.setEncoding("utf8"); // a character split across two reads stays whole
    child.stdout.on("data", (d: string) => {
      stdout += d;
      opts.onStdout?.(d);
    });
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.on("error", () => {}); // the CLI may exit before reading all input; its exit code says why
    child.on("error", (err: NodeJS.ErrnoException) =>
      settle(() => reject(err.code === "ENOENT" ? new CommandNotFound(`"${command}" was not found. Is it installed and on PATH?`) : err)),
    );
    child.on("close", (code) =>
      settle(() => (code === 0 ? resolve({ stdout, stderr }) : reject(new ProcessFailed(`${command} exited with code ${code}: ${stderr.trim().slice(-500)}`, stdout)))),
    );
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    child.stdin.end(opts.stdin ?? "");
  });
}

/** This process's environment with one variable set, for a CLI told to use a stored key. Left alone, a CLI inherits the environment as it is. */
export const envWith = (name: string, value: string | undefined): NodeJS.ProcessEnv | undefined =>
  value === undefined ? undefined : { ...process.env, [name]: value };
