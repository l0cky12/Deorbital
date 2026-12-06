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

/** The `result` event a stream-json run ends with, if stdout holds one. */
function resultEvent(stdout: string): Record<string, unknown> | undefined {
  for (const line of stdout.split("\n").reverse()) {
    if (!line.includes('"result"')) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (isRecord(event) && event.type === "result") return event;
    } catch {
      // a line that is not JSON is not the result
    }
  }
  return undefined;
}

function parseResult(stdout: string): RunResult {
  const out = resultEvent(stdout);
  if (!out || typeof out.result !== "string") throw new Error("claude returned no result text");
  if (out.is_error === true) throw new Error(`claude reported an error: ${out.result}`);
  return { text: out.result, usage: claudeUsage(out) };
}

/** The CLI exits non-zero for some errors, such as a refused key, and says what it was in its result event. Use that text, else the exit message. */
function reportedError(err: unknown): unknown {
  if (!(err instanceof ProcessFailed)) return err;
  const out = resultEvent(err.stdout);
  if (out?.is_error === true && typeof out.result === "string") return new Error(`claude reported an error: ${out.result}`);
  return err;
}

/**
 * Pass the text of the CLI's stream-json lines to `onText` as it is written. Only the main conversation's text counts: a subagent's
 * events carry a `parent_tool_use_id`. Each new message after the first starts after a blank line, so text written before a tool call
 * does not run into the answer. `shown` says whether any text went out.
 */
function streamText(onText: (chunk: string) => void): { feed: (chunk: string) => void; shown: () => boolean } {
  let pending = "";
  let shown = false;
  let fresh = true;
  const handleLine = (line: string): void => {
    let out: unknown;
    try {
      out = JSON.parse(line);
    } catch {
      return; // the result event decides whether the run worked
    }
    if (!isRecord(out) || out.type !== "stream_event" || (out.parent_tool_use_id ?? null) !== null || !isRecord(out.event)) return;
    const event = out.event;
    if (event.type === "message_start") fresh = true;
    const delta = event.type === "content_block_delta" && isRecord(event.delta) ? event.delta : undefined;
    if (delta?.type !== "text_delta" || typeof delta.text !== "string" || delta.text === "") return;
    onText(fresh && shown ? "\n\n" + delta.text : delta.text);
    fresh = false;
    shown = true;
  };
  const feed = (chunk: string): void => {
    pending += chunk;
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      handleLine(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
    }
  };
  return { feed, shown: () => shown };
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
      const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", model, ...(effort ? ["--effort", effort] : [])];
      const env = envWith("ANTHROPIC_API_KEY", apiKey);
      const stream = onText && streamText(onText);
      const { stdout } = await runProcess(command, args, { stdin: prompt, cwd, signal, env, onStdout: stream?.feed }).catch((err: unknown) => {
        throw reportedError(err);
      });
      const result = parseResult(stdout);
      if (stream && !stream.shown()) onText?.(result.text); // a CLI that streamed no text still hands over its answer
      return result;
    },
  };
}
