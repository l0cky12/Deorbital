import type { ModelInfo } from "./types.ts";

/**
 * Claude Code has no command that lists models, so this file is the list: add a line when a model ships. `--model` takes
 * a full id, and also the aliases below it, which each resolve to the latest model of that family.
 * `efforts` are the levels the installed CLI accepts for `--effort`. It does not say which model takes which, so every model lists them all.
 */
export const claudeModels = (efforts: string[]): ModelInfo[] =>
  [
    ["claude-opus-5-5", "Claude Opus 5.5"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["claude-haiku-5-5", "Claude Haiku 5.5"],
    ["claude-fable-5-2", "Claude Fable 5.2"],
    ["opus", "Claude Opus (latest)"],
    ["sonnet", "Claude Sonnet (latest)"],
    ["haiku", "Claude Haiku (latest)"],
  ].map(([id, name]) => ({ id: id!, name: name!, contextLength: null, listed: true, efforts, defaultEffort: null }));
