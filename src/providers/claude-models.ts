import type { ModelInfo } from "./types.ts";

/** The levels `claude --help` lists for `--effort`. The CLI does not say which model takes which, so every model lists them all. */
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const claude = (id: string, name: string): ModelInfo => ({ id, name, contextLength: null, listed: true, efforts: EFFORTS, defaultEffort: null });

/**
 * Claude Code has no command that lists models, so this file is the list: add a line when a model ships. `--model` takes
 * a full id, and also the aliases below it, which each resolve to the latest model of that family.
 */
export const CLAUDE_MODELS: readonly ModelInfo[] = [
  claude("claude-opus-5-5", "Claude Opus 5.5"),
  claude("claude-sonnet-5-5", "Claude Sonnet 5.5"),
  claude("claude-haiku-5-5", "Claude Haiku 5.5"),
  claude("claude-fable-5-2", "Claude Fable 5.2"),
  claude("opus", "Claude Opus (latest)"),
  claude("sonnet", "Claude Sonnet (latest)"),
  claude("haiku", "Claude Haiku (latest)"),
];
