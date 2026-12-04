import { CLAUDE_MODELS } from "./claude-models.ts";
import { runProcess } from "./process.ts";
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

function parseResult(stdout: string): RunResult {
  const out: unknown = JSON.parse(stdout);
  if (!isRecord(out) || typeof out.result !== "string") throw new Error("claude returned no result text");
  if (out.is_error === true) throw new Error(`claude reported an error: ${out.result}`);
  return { text: out.result, usage: claudeUsage(out) };
}

/**
 * Runs `claude -p`. Only the model and output format are set. Permissions, tools and sandboxing stay
 * entirely with the CLI and the user's own Claude Code settings.
 */
export function claudeDriver(command = "claude"): Driver {
  return {
    listModels: async () => [...CLAUDE_MODELS],
    async run({ model, prompt, cwd, signal, onText }) {
      const { stdout } = await runProcess(command, ["-p", "--output-format", "json", "--model", model], { stdin: prompt, cwd, signal });
      const result = parseResult(stdout);
      onText?.(result.text);
      return result;
    },
  };
}
