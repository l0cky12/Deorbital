import { runProcess } from "./process.ts";
import { isRecord, type Driver, type ModelInfo } from "./types.ts";

/**
 * Claude Code has no command that lists models, but `--model` takes these aliases and resolves each to the
 * latest model of that family. A full model name also works if a bot stores one.
 */
const ALIASES: ModelInfo[] = [
  { id: "opus", name: "Claude Opus (latest)", contextLength: null },
  { id: "sonnet", name: "Claude Sonnet (latest)", contextLength: null },
  { id: "haiku", name: "Claude Haiku (latest)", contextLength: null },
];

/**
 * Runs `claude -p`. Only the model and output format are set. Permissions, tools and sandboxing stay
 * entirely with the CLI and the user's own Claude Code settings.
 */
export function claudeDriver(command = "claude"): Driver {
  return {
    listModels: async () => ALIASES,
    async run({ model, prompt, cwd, signal, onText }) {
      const { stdout } = await runProcess(command, ["-p", "--output-format", "json", "--model", model], {
        stdin: prompt,
        cwd,
        signal,
      });
      const out: unknown = JSON.parse(stdout);
      if (!isRecord(out) || typeof out.result !== "string") throw new Error("claude returned no result text");
      if (out.is_error === true) throw new Error(`claude reported an error: ${out.result}`);
      onText?.(out.result);
      return { text: out.result };
    },
  };
}
