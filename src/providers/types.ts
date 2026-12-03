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
  /** `cancel` ends this call's wait for the owner's approval and closes its card, as the turn's own signal does. */
  call(name: string, args: unknown, cancel?: AbortSignal): Promise<string>;
  /** Present when the set holds the computer tool, whose run has its own limits and sends screenshots. */
  screen?: ScreenLoop;
  /**
   * Why the bot cannot use the laptop its computer grant names, when it cannot. A CLI driver then refuses to run, so
   * a bot meant for the locked-down screen route never falls back to the CLI's own tools.
   */
  screenUnavailable?: string;
};

/** A CLI bot that may use a laptop's screen cannot reach its laptop now. Never a rate limit, whatever its words say. */
export class ScreenUnavailable extends Error {}

/** An image for the model, as base64. */
export type Image = { mime: string; data: string };

/**
 * How a run with the computer tool differs from other tool runs. The OpenRouter loop asks `stopReason` before each
 * round, sends the screenshot `takeScreenshot` hands it as the next user message, and calls `end` when the run ends.
 */
export type ScreenLoop = {
  /**
   * Hold the laptop from now on, so the kill switch ends the run even before its first action. A run on a CLI calls
   * this before it starts the CLI. Throws a `LinkError` when the laptop is no longer paired.
   */
  claim(): void;
  /**
   * Why the run must end before the next round, in words for the owner, or undefined to go on. It replaces the usual
   * round limit. `rounds` is the number of rounds done, `spent` the run's usage so far, and `last` the usage the
   * latest round reported, undefined before the first round and null when that round reported none.
   */
  stopReason(run: { rounds: number; spent: Usage | undefined; last: Usage | null | undefined }): string | undefined;
  /** The newest screenshot the calls since the last take produced, once. */
  takeScreenshot(): Image | undefined;
  /**
   * The run is over: let go of the laptop. A command-line tool reports no usage per step, so a run on one passes how
   * many steps it took, and the activity log gets that and the run's time instead. A CLI run calls this twice: without
   * `cli` the moment it stops, and with it once its last call has settled.
   */
  end(cli?: { steps: number }): void;
};

export type RunRequest = {
  model: string;
  prompt: string;
  /**
   * OpenRouter loops: it sends these as function definitions, runs each call the model makes through `call`,
   * and sends the results back until the model answers. Then `onText` gets the answer once, as the CLI
   * drivers do. The CLI drivers ignore this field, and run their own tools under their own safety model, unless it
   * holds the computer tool (`screen`): then they lock their own tools away and reach the computer tool through a relay.
   */
  tools?: ToolSet;
  /** The bot's workspace. Used by the CLI drivers; OpenRouter has no working directory. */
  cwd?: string;
  signal?: AbortSignal;
  /**
   * Called with each piece of the reply as it arrives. OpenRouter streams token by token. The CLI drivers
   * call it once with the whole reply. `run` still resolves with the full text either way.
   */
  onText?: (chunk: string) => void;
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
