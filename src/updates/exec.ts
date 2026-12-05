import { execFile } from "node:child_process";

// Nothing in this file may import from outside node: and ./ files that obey the same rule: the boot guard (guard.ts) runs it
// before node_modules is known to be good.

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

/** The last line that says what went wrong. npm ends with a pointer to its log file, which is a path on this machine and no reason. */
export const lastLine = (text: string): string =>
  text.split("\n").map((l) => l.trim()).filter((l) => l && !/complete log of this run/i.test(l)).at(-1)?.slice(0, 300) ?? "no details";
