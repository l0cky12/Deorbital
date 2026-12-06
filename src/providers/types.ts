import type { ProviderId } from "../vault/vault.ts";

/**
 * One selectable model, in the same shape for every provider. `id` is what the provider expects as its model name.
 * `listed` is the provider's own flag (Codex hides some models from its own picker). `efforts` are the reasoning
 * levels it accepts for this model, empty when it has none, and `defaultEffort` the one it uses when none is sent.
 */
export type ModelInfo = {
  id: string;
  name: string;
  contextLength: number | null;
  listed: boolean;
  efforts: string[];
  defaultEffort: string | null;
};

/** What a command-line provider's tool is on this machine: missing, or installed with the first line of `--version`. */
export type Runtime = { installed: boolean; version: string | null };

/** A function the model may call. `parameters` is a JSON Schema object. */
export type ToolDefinition = { name: string; description: string; parameters: Record<string, unknown> };

/**
 * Tools a driver offers the model, and how a call runs. `call` resolves with the text the model reads
 * as the result: a refused or failed call is a result, not a rejection, so the model can react to it. Only an aborted turn rejects.
 */
export type ToolSet = {
  definitions: ToolDefinition[];
  call(name: string, args: unknown): Promise<string>;
};

/** A tool call a provider's own tool wants to make, in words a person can read. */
export type PermissionAsk = {
  /** What the tool wants to do, as it described it. One line, no key, at most 300 characters. */
  summary: string;
  /** The tool's own kind for it ("edit", "delete", "execute", "fetch" and so on), when it gave one. */
  kind?: string;
  /** Files the call names, up to five. */
  paths: string[];
};

export type RunRequest = {
  model: string;
  /** A level from the model's `efforts`. Left out, the provider uses the model's default. OpenRouter models list none, so it ignores this. */
  effort?: string;
  prompt: string;
  /**
   * OpenRouter loops: it sends these as function definitions, runs each call the model makes through `call`,
   * and sends the results back until the model answers. The CLI drivers ignore this field, and run their own
   * tools under their own safety model.
   */
  tools?: ToolSet;
  /** The bot's workspace. Used by the CLI drivers; OpenRouter has no working directory. */
  cwd?: string;
  signal?: AbortSignal;
  /**
   * Called with each piece of the reply as it arrives. OpenRouter and the Claude CLI stream it as it is written, with tools too:
   * text written before a tool call shows as well, and the next round's text starts after a blank line. An ACP tool calls it as the tool
   * reports text. The Codex CLI calls it once with the whole reply. `run` resolves with the final answer alone, which is what a reply stores.
   */
  onText?: (chunk: string) => void;
  /**
   * Asked by a driver whose tool wants permission for one of its own tool calls (an ACP tool does). Resolves true to allow
   * that one call. False, a rejection or no function at all refuses it: a run nobody can answer must not approve its own actions.
   * It never grants more than the one call, and it is not asked when the tool offers no one-time allow. `signal` aborts when the run stops or ends, so a caller can close what it showed.
   */
  approve?: (ask: PermissionAsk, signal?: AbortSignal) => Promise<boolean>;
  /** Called with what each round of a tool loop reported, as it arrives, so a caller can stop a run that has spent enough. */
  onUsage?: (usage: Usage) => void;
};

/** What a run cost, as the provider reported it. A field is null when the provider did not say. */
export type Usage = { inputTokens: number | null; outputTokens: number | null; costUsd: number | null };

/** `usage` is absent when the provider reports nothing, as the Codex CLI does. */
export type RunResult = { text: string; usage?: Usage };

export type Driver = {
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
  run(req: RunRequest): Promise<RunResult>;
};

/** What a bot stores to say which provider and model it uses. Switching a bot's model means storing a new one. */
export type ModelSelection = { providerId: ProviderId; model: string };

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** Read a usage report: token counts under either name, and a cost in US dollars. Undefined if it holds none of them. */
export function parseUsage(v: unknown, names: { input: string; output: string; cost: string }): Usage | undefined {
  if (!isRecord(v)) return undefined;
  const usage = { inputTokens: count(v[names.input]), outputTokens: count(v[names.output]), costUsd: count(v[names.cost]) };
  return usage.inputTokens === null && usage.outputTokens === null && usage.costUsd === null ? undefined : usage;
}

const spentBy = new WeakMap<object, Usage>();

/**
 * Note on a run's error what the run spent before it failed, so the caller can still record it. Returns the error.
 * No usage clears an older note: an abort reason is one object that a helper's run and the run that handed it the task
 * both throw, and each must record only its own spend.
 */
export function withSpent(err: unknown, usage: Usage | undefined): unknown {
  if (typeof err === "object" && err !== null) {
    if (usage) spentBy.set(err, usage);
    else spentBy.delete(err);
  }
  return err;
}

/** What a failed run spent before its error, if the run said. */
export const spentBefore = (err: unknown): Usage | undefined => (typeof err === "object" && err !== null ? spentBy.get(err) : undefined);

/** Total two reports. A field stays null only when neither report had it. */
export function addUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a || !b) return a ?? b;
  const sum = (x: number | null, y: number | null): number | null => (x === null && y === null ? null : (x ?? 0) + (y ?? 0));
  return { inputTokens: sum(a.inputTokens, b.inputTokens), outputTokens: sum(a.outputTokens, b.outputTokens), costUsd: sum(a.costUsd, b.costUsd) };
}
