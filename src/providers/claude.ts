import { claudeModels } from "./claude-models.ts";
import { envWith, ProcessFailed, runProcess } from "./process.ts";
import { isRecord, type Driver, type RunResult, type Usage } from "./types.ts";

/** The CLI reports the run's cost in dollars and its tokens in `usage`. Cached input tokens count as input. */
function claudeUsage(out: Record<string, unknown>): Usage | undefined {
  const tokens = isRecord(out.usage) ? out.usage : {};
  const n = (v: unknown): number | null => (typeof v === "number" && v >= 0 ? v : null);
  const input = [tokens.input_tokens, tokens.cache_creation_input_tokens, tokens.cache_read_input_tokens].map(n);
  const usage: Usage = {
    inputTokens: input.every((v) => v === null) ? null : input.reduce<number>((sum, v) => sum + (v ?? 0), 0),
    outputTokens: n(tokens.output_tokens),
    costUsd: n(out.total_cost_usd),
  };
  return usage.inputTokens === null && usage.outputTokens === null && usage.costUsd === null ? undefined : usage;
}

/**
 * The levels the installed CLI names for `--effort` in its help, like "(low, medium, high)". Only that option's own lines count: its description
 * wraps onto indented lines, and the next option starts a new entry. None when the help does not say, so no effort is offered.
 */
export function effortLevels(help: string): string[] {
  const lines = help.split("\n");
  const start = lines.findIndex((l) => /^\s*(-\w,\s*)?--effort\b/.test(l));
  if (start < 0) return [];
  const indent = lines[start]!.search(/\S/);
  const entry = [lines[start]!];
  for (const l of lines.slice(start + 1)) {
    if (l.search(/\S/) <= indent || l.trim().startsWith("-")) break;
    entry.push(l);
  }
  const listed = /\(([^)]*)\)/.exec(entry.join(" ").replace(/\s+/g, " "))?.[1] ?? "";
  return listed.split(",").map((l) => l.trim()).filter((l) => /^[a-z]+$/.test(l));
}

/**
 * The help text, or "" when it fails or has not answered by `timeoutMs`. The answer does not wait for a stuck process to finish dying.
 * A stop from the caller rejects at once, whatever the process is doing.
 */
function readHelp(command: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const limit = new AbortController();
  return new Promise((resolve, reject) => {
    const settle = (done: () => void): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      done();
    };
    const stop = (): void => settle(() => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError", cause: signal?.reason })));
    const timer = setTimeout(() => {
      settle(() => resolve(""));
      limit.abort();
    }, timeoutMs);
    if (signal?.aborted) return stop();
    signal?.addEventListener("abort", stop, { once: true });
    runProcess(command, ["--help"], { signal: signal ? AbortSignal.any([signal, limit.signal]) : limit.signal }).then(
      (out) => settle(() => resolve(out.stdout)),
      (err: unknown) => settle(() => (signal?.aborted ? reject(err) : resolve(""))),
    );
  });
}

function parseResult(stdout: string): RunResult {
  const out: unknown = JSON.parse(stdout);
  if (!isRecord(out) || typeof out.result !== "string") throw new Error("claude returned no result text");
  if (out.is_error === true) throw new Error(`claude reported an error: ${out.result}`);
  return { text: out.result, usage: claudeUsage(out) };
}

/** The CLI exits non-zero for some errors, such as a refused key, and says what it was in its JSON result. Use that text, else the exit message. */
function reportedError(err: unknown): unknown {
  if (!(err instanceof ProcessFailed)) return err;
  try {
    const out: unknown = JSON.parse(err.stdout);
    if (isRecord(out) && out.is_error === true && typeof out.result === "string") return new Error(`claude reported an error: ${out.result}`);
  } catch {
    // not JSON: the exit message is all there is
  }
  return err;
}

/**
 * Runs `claude -p`. Only the model, its effort and the output format are set. Permissions, tools and sandboxing stay
 * entirely with the CLI and the user's own Claude Code settings. With an `apiKey` the CLI gets it as `ANTHROPIC_API_KEY`,
 * which the CLI prefers over the claude.ai login on the machine. Without one it uses that login.
 */
export function claudeDriver(command = "claude", helpTimeoutMs = 2000, apiKey?: string): Driver {
  return {
    // The list is fixed. Only the effort levels come from the CLI, so a help that fails or hangs costs the levels, not the models.
    listModels: async (signal) => claudeModels(effortLevels(await readHelp(command, helpTimeoutMs, signal))),
    async run({ model, effort, prompt, cwd, signal, onText }) {
      const args = ["-p", "--output-format", "json", "--model", model, ...(effort ? ["--effort", effort] : [])];
      const { stdout } = await runProcess(command, args, { stdin: prompt, cwd, signal, env: envWith("ANTHROPIC_API_KEY", apiKey) }).catch((err: unknown) => {
        throw reportedError(err);
      });
      const result = parseResult(stdout);
      onText?.(result.text);
      return result;
    },
  };
}
