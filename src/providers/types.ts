import type { ProviderId } from "../vault/vault.ts";

/** One selectable model, in the same shape for every provider. `id` is what the provider expects as its model name. */
export type ModelInfo = { id: string; name: string; contextLength: number | null };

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

export type RunRequest = {
  model: string;
  prompt: string;
  /**
   * OpenRouter loops: it sends these as function definitions, runs each call the model makes through `call`,
   * and sends the results back until the model answers. Then `onText` gets the answer once, as the CLI
   * drivers do. The CLI drivers ignore this field: they run their own tools under their own safety model.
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

export type RunResult = { text: string };

export type Driver = {
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
  run(req: RunRequest): Promise<RunResult>;
};

/** What a bot stores to say which provider and model it uses. Switching a bot's model means storing a new one. */
export type ModelSelection = { providerId: ProviderId; model: string };

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
