import { spawn } from "node:child_process";

/**
 * Run a CLI to completion with `stdin` as its input. Resolves with stdout, rejects with the CLI's own
 * stderr on a non-zero exit. The prompt travels on stdin, so it never shows up in a process listing.
 */
export function runProcess(
  command: string,
  args: string[],
  opts: { stdin?: string; cwd?: string; signal?: AbortSignal; env?: Record<string, string> } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = opts.env ? { ...process.env, ...opts.env } : undefined;
    const child = spawn(command, args, { cwd: opts.cwd, signal: opts.signal, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.on("error", () => {}); // the CLI may exit before reading all input; its exit code says why
    child.on("error", (err: NodeJS.ErrnoException) =>
      reject(err.code === "ENOENT" ? new Error(`"${command}" was not found. Is it installed and on PATH?`) : err),
    );
    child.on("close", (code) =>
      code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${command} exited with code ${code}: ${stderr.trim().slice(-500)}`)),
    );
    child.stdin.end(opts.stdin ?? "");
  });
}
