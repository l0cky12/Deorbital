import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

export const RUN_COMMAND = "run_command";

export const DEFAULT_TIMEOUT_SECONDS = 60;
export const MAX_TIMEOUT_SECONDS = 300;
export const MAX_OUTPUT_BYTES = 64 * 1024;
export const MAX_COMMAND_CHARS = 4000;

/** Where the workspace appears inside the sandbox, and the command's working directory and HOME. */
const SANDBOX_WORKSPACE = "/workspace";

/** The command sees only this environment, whatever the host has. */
const SANDBOX_ENV = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: SANDBOX_WORKSPACE, LANG: "C.UTF-8" };

/** The only /etc files the command sees: what the dynamic linker and the alternatives system need to start a program. */
const ETC_FILES = ["/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives"];
const SYSTEM_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"];

/** A sandbox the startup probe proved works on this machine. */
export type Shell = {
  bwrap: string;
  /** The folder every bot's workspace lives in. A workspace outside it is refused. */
  workspacesRoot: string;
};

const invalid = (message: string) => ({ ok: false as const, reason: "invalid_input", message });

/**
 * The bwrap argv for one command. `--unshare-all` takes the network, process, IPC, user and hostname namespaces,
 * `--clearenv` drops the host's environment, and the root is a fresh read-only tmpfs. Only the workspace is writable
 * (besides the fresh /tmp), the system dirs are read-only, and no home dir, data dir or secret is mounted.
 */
export function sandboxArgs(workspace: string, command: readonly string[]): string[] {
  const args = ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--hostname", "sandbox"];
  for (const dir of SYSTEM_DIRS) args.push("--ro-bind-try", dir, dir);
  for (const file of ETC_FILES) args.push("--ro-bind-try", file, file);
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
  args.push("--bind", workspace, SANDBOX_WORKSPACE, "--chdir", SANDBOX_WORKSPACE);
  for (const [name, value] of Object.entries(SANDBOX_ENV)) args.push("--setenv", name, value);
  args.push("--remount-ro", "/", "--", ...command);
  return args;
}

/** Keeps the first `max` bytes of a stream and counts the rest, so a noisy command cannot fill memory. */
class Capture {
  private readonly chunks: Buffer[] = [];
  private kept = 0;
  dropped = 0;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  add(chunk: Buffer): void {
    const room = this.max - this.kept;
    if (room > 0) {
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      this.chunks.push(part);
      this.kept += part.length;
      this.dropped += chunk.length - part.length;
    } else {
      this.dropped += chunk.length;
    }
  }
  get truncated(): boolean {
    return this.dropped > 0;
  }
  text(): string {
    const text = Buffer.concat(this.chunks).toString("utf8");
    return this.truncated ? `${text}\n[output truncated: kept the first ${this.max} bytes, dropped ${this.dropped} more]` : text;
  }
}

type Spawned = { exitCode: number | null; signal: string | null; timedOut: boolean; stdout: Capture; stderr: Capture; spawnError?: Error };

/** Starts bwrap with an argv array, never a shell string, and kills its whole process group on a timeout or an abort. */
function runBwrap(bwrap: string, args: string[], timeoutMs: number, maxBytes: number, signal?: AbortSignal): Promise<Spawned> {
  return new Promise((resolve) => {
    const stdout = new Capture(maxBytes);
    const stderr = new Capture(maxBytes);
    if (signal?.aborted) return resolve({ exitCode: null, signal: "SIGKILL", timedOut: false, stdout, stderr });
    const child = spawn(bwrap, args, { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { PATH: process.env.PATH ?? SANDBOX_ENV.PATH } });
    let timedOut = false;
    let settled = false;
    const kill = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); // bwrap leads its own group; its pid namespace dies with it
      } catch {
        child.kill("SIGKILL");
      }
    };
    const finish = (result: Partial<Spawned>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode: null, signal: null, timedOut, stdout, stderr, ...result });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      // A grandchild that escaped could hold the pipes open, so stop waiting for them shortly after the kill.
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ signal: "SIGKILL" });
      }, 2000).unref();
    }, timeoutMs);
    const onAbort = (): void => kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (c: Buffer) => stdout.add(c));
    child.stderr.on("data", (c: Buffer) => stderr.add(c));
    child.on("error", (spawnError) => finish({ spawnError }));
    child.on("close", (exitCode, sig) => finish({ exitCode, signal: sig }));
  });
}

/**
 * Whether bwrap exists and can start a sandbox here: it needs the program, and user namespaces the kernel allows.
 * Returns the `Shell` to give the toolbox, or undefined, in which case the tool is not offered and nothing runs
 * without bwrap. Run it once at startup.
 */
export async function startShell(opts: { workspacesRoot: string; bwrap?: string }): Promise<Shell | undefined> {
  const bwrap = opts.bwrap ?? "bwrap";
  const probe = mkdtempSync(join(tmpdir(), "deorbital-bwrap-probe-"));
  try {
    const run = await runBwrap(bwrap, sandboxArgs(probe, ["true"]), 10_000, 1024);
    if (run.spawnError || run.timedOut || run.exitCode !== 0) return undefined;
    return { bwrap, workspacesRoot: opts.workspacesRoot };
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

/** The workspace's real path, created if a bot has none yet, or undefined when it is not inside `root`. */
export function resolveWorkspace(root: string, workspace: string): string | undefined {
  if (!isAbsolute(root) || !isAbsolute(workspace)) return undefined;
  mkdirSync(root, { recursive: true });
  const realRoot = realpathSync(root);
  const lexical = relative(root, workspace);
  if (lexical === "" || lexical === ".." || lexical.startsWith(`..${sep}`) || isAbsolute(lexical)) return undefined;
  mkdirSync(workspace, { recursive: true });
  const real = realpathSync(workspace);
  const inside = relative(realRoot, real);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
  return real;
}

/**
 * The `run_command` tool: one command in the bot's own workspace, under bubblewrap with no network, a timeout and a
 * size cap. It declares `risk: "shell"`, the highest, so the approval layer asks a person before every call and no
 * rule lets one through. The command runs as `sh -c` only inside the sandbox; on the host bwrap gets an argv array.
 */
export function createRunCommand(opts: { shell: Shell; workspace: string; signal?: AbortSignal; maxOutputBytes?: number }) {
  const { shell, workspace, signal, maxOutputBytes = MAX_OUTPUT_BYTES } = opts;
  return {
    name: RUN_COMMAND,
    risk: "shell" as const,
    prepare(raw: unknown) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return invalid("input must be an object");
      const input = raw as Record<string, unknown>;
      const command = input.command;
      if (typeof command !== "string" || command.trim() === "") return invalid("command must be the text to run");
      if (command.length > MAX_COMMAND_CHARS) return invalid(`command is at most ${MAX_COMMAND_CHARS} characters`);
      if (command.includes("\u0000")) return invalid("command must not contain a null character");
      const seconds = input.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS;
      if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TIMEOUT_SECONDS) {
        return invalid(`timeout_seconds must be a whole number from 1 to ${MAX_TIMEOUT_SECONDS}`);
      }
      return {
        ok: true as const,
        summary: `Run in the workspace with no network (${seconds}s limit): ${command}`,
        async run(): Promise<unknown> {
          const real = resolveWorkspace(shell.workspacesRoot, workspace);
          if (!real) return { ok: false, reason: "invalid_workspace", message: "this bot's workspace is not inside the app's workspaces folder, so nothing ran" };
          const out = await runBwrap(shell.bwrap, sandboxArgs(real, ["sh", "-c", command]), seconds * 1000, maxOutputBytes, signal);
          // No fallback: if bwrap will not start, the command does not run.
          if (out.spawnError) return { ok: false, reason: "sandbox_unavailable", message: "the sandbox could not start, so nothing ran" };
          return {
            ok: true,
            exitCode: out.exitCode,
            signal: out.signal,
            timedOut: out.timedOut,
            stdout: out.stdout.text(),
            stderr: out.stderr.text(),
            truncated: { stdout: out.stdout.truncated, stderr: out.stderr.truncated },
          };
        },
      };
    },
  };
}
