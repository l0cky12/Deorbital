import { Unauthorized } from "./retry.ts";
import { addUsage, isRecord, parseUsage, withSpent, type Driver, type ModelInfo, type ToolSet, type Usage } from "./types.ts";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/** Rounds in which the model may call tools. After that it must answer, so a loop cannot run forever. */
export const MAX_TOOL_ROUNDS = 8;

type WireMessage = Record<string, unknown>;

export type OpenRouterOptions = { apiKey: string; baseUrl?: string; fetch?: typeof fetch };

/** Turn the `/models` response into the shared shape. Entries without a usable id are dropped. */
export function parseModels(body: unknown): ModelInfo[] {
  if (!isRecord(body) || !Array.isArray(body.data)) throw new Error("OpenRouter models response has no data list");
  return body.data.flatMap((m): ModelInfo[] => {
    if (!isRecord(m) || typeof m.id !== "string" || m.id === "") return [];
    return [
      {
        id: m.id,
        name: typeof m.name === "string" ? m.name : m.id,
        contextLength: typeof m.context_length === "number" ? m.context_length : null,
        listed: true,
        efforts: [],
        defaultEffort: null,
      },
    ];
  });
}

/** OpenRouter reports `usage.cost` in dollars on every response, with the token counts beside it. */
const readUsage = (body: unknown): Usage | undefined =>
  isRecord(body) ? parseUsage(body.usage, { input: "prompt_tokens", output: "completion_tokens", cost: "cost" }) : undefined;

function parseReply(body: unknown): string {
  if (isRecord(body) && isRecord(body.error)) throw new Error(`OpenRouter error: ${String(body.error.message)}`);
  const choice = isRecord(body) && Array.isArray(body.choices) ? body.choices[0] : undefined;
  const content = isRecord(choice) && isRecord(choice.message) ? choice.message.content : undefined;
  if (typeof content !== "string") throw new Error("OpenRouter reply has no text");
  return content;
}

type ToolCall = { id: string; name: string; arguments: string };
type Turn = { message: WireMessage; text: string; calls: ToolCall[]; usage?: Usage };

/** Read one assistant turn from a tools-enabled reply: its text, and the calls it wants made. */
function parseTurn(body: unknown): Turn {
  if (isRecord(body) && isRecord(body.error)) throw new Error(`OpenRouter error: ${String(body.error.message)}`);
  const choice = isRecord(body) && Array.isArray(body.choices) ? body.choices[0] : undefined;
  const message = isRecord(choice) && isRecord(choice.message) ? choice.message : undefined;
  if (!message) throw new Error("OpenRouter reply has no message");
  const raw = message.tool_calls === undefined || message.tool_calls === null ? [] : message.tool_calls;
  if (!Array.isArray(raw)) throw new Error("OpenRouter sent tool calls that are not a list");
  const calls = raw.map((c): ToolCall => {
    const fn = isRecord(c) ? c.function : undefined;
    if (!isRecord(c) || typeof c.id !== "string" || !isRecord(fn) || typeof fn.name !== "string" || typeof fn.arguments !== "string") {
      throw new Error("OpenRouter sent a malformed tool call");
    }
    return { id: c.id, name: fn.name, arguments: fn.arguments };
  });
  return { message, text: typeof message.content === "string" ? message.content : "", calls, usage: readUsage(body) };
}

/** Run one model-requested call. Arguments that are not JSON go back to the model as the result. */
function runCall(tools: ToolSet, c: ToolCall): Promise<string> {
  let args: unknown;
  try {
    args = JSON.parse(c.arguments === "" ? "{}" : c.arguments);
  } catch {
    return Promise.resolve(JSON.stringify({ ok: false, reason: "invalid_input", message: "the arguments were not valid JSON" }));
  }
  return tools.call(c.name, args);
}

/** Read an OpenRouter server-sent-events stream, passing each piece of text to `onText`. Returns all of it, and the usage the last event carries. */
async function readStream(res: Response, onText: (chunk: string) => void): Promise<{ text: string; usage?: Usage }> {
  const decoder = new TextDecoder();
  let pending = "";
  let text = "";
  let usage: Usage | undefined;

  const handleLine = (line: string): void => {
    if (!line.startsWith("data:")) return; // blank lines and ": OPENROUTER PROCESSING" keep-alives
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") return;
    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      throw new Error("OpenRouter sent a stream event that is not JSON");
    }
    if (isRecord(event) && isRecord(event.error)) throw new Error(`OpenRouter error: ${String(event.error.message)}`);
    usage = readUsage(event) ?? usage;
    const choice = isRecord(event) && Array.isArray(event.choices) ? event.choices[0] : undefined;
    const piece = isRecord(choice) && isRecord(choice.delta) ? choice.delta.content : undefined;
    if (typeof piece === "string" && piece !== "") {
      text += piece;
      onText(piece);
    }
  };

  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(bytes, { stream: true });
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      handleLine(pending.slice(0, newline).trim());
      pending = pending.slice(newline + 1);
    }
  }
  handleLine((pending + decoder.decode()).trim());
  return { text, usage };
}

/** OpenRouter answered, and said the key is not valid. */
export class KeyRejected extends Error {}

/**
 * Ask OpenRouter whether `apiKey` is valid, before it is stored. `/models` is public and accepts any key, so
 * this uses `/key`, which answers 401 for a key it does not know. It spends no credits.
 * Rejects with KeyRejected for a bad key and with a plain Error when OpenRouter cannot say.
 */
export async function checkApiKey(
  { apiKey, baseUrl = OPENROUTER_BASE_URL, fetch: doFetch = fetch }: OpenRouterOptions,
  signal?: AbortSignal,
): Promise<void> {
  const res = await doFetch(`${baseUrl}/key`, { headers: { Authorization: `Bearer ${apiKey}` }, signal });
  await res.body?.cancel();
  if (res.status === 401 || res.status === 403) throw new KeyRejected(`OpenRouter did not accept this key (${res.status})`);
  if (!res.ok) throw new Error(`OpenRouter answered ${res.status} when the key was checked`);
}

export function openRouterDriver({ apiKey, baseUrl = OPENROUTER_BASE_URL, fetch: doFetch = fetch }: OpenRouterOptions): Driver {
  async function request(path: string, init: RequestInit): Promise<Response> {
    const res = await doFetch(`${baseUrl}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    });
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => undefined);
      const message = isRecord(body) && isRecord(body.error) ? String(body.error.message) : res.statusText;
      throw new (res.status === 401 || res.status === 403 ? Unauthorized : Error)(`OpenRouter ${res.status}: ${message}`);
    }
    return res;
  }

  const call = async (path: string, init: RequestInit): Promise<unknown> =>
    (await request(path, init)).json().catch(() => undefined);

  /**
   * Ask, run the calls the model made, ask again with the results, until it answers. Rounds are not streamed:
   * a streamed call arrives in fragments, and the user waits on the tools anyway. The last round sets
   * `tool_choice: "none"`, so a model that never stops calling still gets one chance to answer.
   */
  async function runWithTools(model: string, prompt: string, tools: ToolSet, signal?: AbortSignal, onUsage?: (usage: Usage) => void): Promise<{ text: string; usage?: Usage }> {
    const functions = tools.definitions.map((d) => ({ type: "function", function: d }));
    const messages: WireMessage[] = [{ role: "user", content: prompt }];
    let usage: Usage | undefined;
    try {
      for (let round = 0; ; round++) {
        const final = round === MAX_TOOL_ROUNDS;
        const body = JSON.stringify({ model, messages, tools: functions, ...(final ? { tool_choice: "none" } : {}) });
        const turn = parseTurn(await call("/chat/completions", { method: "POST", body, signal }));
        usage = addUsage(usage, turn.usage);
        if (turn.usage) onUsage?.(turn.usage);
        if (turn.calls.length === 0) {
          if (turn.text === "") throw new Error("OpenRouter reply has no text");
          return { text: turn.text, usage };
        }
        if (final) throw new Error(`the model was still calling tools after ${MAX_TOOL_ROUNDS} rounds`);
        messages.push(turn.message);
        for (const c of turn.calls) {
          signal?.throwIfAborted(); // a caller that stopped the run on this round's usage does not want its tools run
          messages.push({ role: "tool", tool_call_id: c.id, content: await runCall(tools, c) });
        }
      }
    } catch (err) {
      throw withSpent(err, usage); // the rounds before the failure were paid for
    }
  }

  return {
    async listModels(signal) {
      return parseModels(await call("/models", { method: "GET", signal }));
    },
    async run({ model, prompt, signal, onText, tools, onUsage }) {
      if (tools && tools.definitions.length > 0) {
        const result = await runWithTools(model, prompt, tools, signal, onUsage);
        onText?.(result.text);
        return result;
      }
      const messages = [{ role: "user", content: prompt }];
      if (!onText) {
        const body = JSON.stringify({ model, messages });
        const reply = await call("/chat/completions", { method: "POST", body, signal });
        return { text: parseReply(reply), usage: readUsage(reply) };
      }
      const body = JSON.stringify({ model, messages, stream: true });
      const res = await request("/chat/completions", { method: "POST", body, signal });
      if (res.headers.get("content-type")?.includes("application/json")) {
        const reply: unknown = await res.json(); // some failures arrive as a plain JSON body with status 200
        const text = parseReply(reply);
        onText(text);
        return { text, usage: readUsage(reply) };
      }
      const streamed = await readStream(res, onText);
      if (streamed.text === "") throw new Error("OpenRouter reply has no text");
      return streamed;
    },
  };
}
