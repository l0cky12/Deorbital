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

/** Streamed reasoning details arrive in pieces that share an `index`. Their text joins up in order; any other field keeps its latest value. */
function mergeDetail(into: Record<string, unknown>[], piece: unknown): void {
  if (!isRecord(piece)) return;
  const same = typeof piece.index === "number" ? into.find((d) => d.index === piece.index) : undefined;
  if (!same) return void into.push({ ...piece });
  for (const [key, value] of Object.entries(piece)) {
    if (typeof value === "string" && typeof same[key] === "string" && ["text", "summary", "data"].includes(key)) same[key] = (same[key] as string) + value;
    else if (value !== null && value !== undefined) same[key] = value;
  }
}

/**
 * Read an OpenRouter server-sent-events stream as one assistant turn, passing each piece of text to `onText` as it arrives.
 * Tool calls and reasoning details arrive in fragments and are put back together, so the turn can be sent back as the model wrote it.
 * The usage is what the last event carries.
 */
async function readStream(res: Response, onText: (chunk: string) => void): Promise<Turn> {
  const decoder = new TextDecoder();
  let pending = "";
  let text = "";
  let reasoning = "";
  let usage: Usage | undefined;
  const details: Record<string, unknown>[] = [];
  const parts = new Map<number, ToolCall>();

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
    const delta = isRecord(choice) && isRecord(choice.delta) ? choice.delta : undefined;
    if (!delta) return;
    if (typeof delta.content === "string" && delta.content !== "") {
      text += delta.content;
      onText(delta.content);
    }
    if (typeof delta.reasoning === "string") reasoning += delta.reasoning;
    if (Array.isArray(delta.reasoning_details)) for (const d of delta.reasoning_details) mergeDetail(details, d);
    if (delta.tool_calls === undefined || delta.tool_calls === null) return;
    if (!Array.isArray(delta.tool_calls)) throw new Error("OpenRouter sent tool calls that are not a list");
    for (const c of delta.tool_calls) {
      if (!isRecord(c) || typeof c.index !== "number") throw new Error("OpenRouter sent a malformed tool call");
      const fn = isRecord(c.function) ? c.function : {};
      const part = parts.get(c.index) ?? { id: "", name: "", arguments: "" };
      if (typeof c.id === "string" && c.id !== "") part.id = c.id;
      if (typeof fn.name === "string") part.name += fn.name;
      if (typeof fn.arguments === "string") part.arguments += fn.arguments;
      parts.set(c.index, part);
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

  const calls = [...parts.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
  if (calls.some((c) => c.id === "" || c.name === "")) throw new Error("OpenRouter sent a malformed tool call");
  const message: WireMessage = {
    role: "assistant",
    content: text === "" ? null : text,
    ...(calls.length > 0 ? { tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })) } : {}),
    ...(reasoning !== "" ? { reasoning } : {}),
    ...(details.length > 0 ? { reasoning_details: details } : {}),
  };
  return { message, text, calls, usage };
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

  /** One round, streamed when there is `onText`. */
  async function ask(body: Record<string, unknown>, signal?: AbortSignal, onText?: (chunk: string) => void): Promise<Turn> {
    if (!onText) return parseTurn(await call("/chat/completions", { method: "POST", body: JSON.stringify(body), signal }));
    const res = await request("/chat/completions", { method: "POST", body: JSON.stringify({ ...body, stream: true }), signal });
    if (!res.headers.get("content-type")?.includes("application/json")) return readStream(res, onText);
    const turn = parseTurn(await res.json()); // some failures arrive as a plain JSON body with status 200
    if (turn.text !== "") onText(turn.text);
    return turn;
  }

  /**
   * Ask, run the calls the model made, ask again with the results, until it answers. The last round sets
   * `tool_choice: "none"`, so a model that never stops calling still gets one chance to answer. With `onText` every round
   * streams: a round only shows it calls no tools once it ends. So text a round writes before a tool call, such as
   * "I'll check that", shows too, and the next round's text starts after a blank line. Only the last round's text is the answer.
   */
  async function runWithTools(model: string, prompt: string, tools: ToolSet, signal?: AbortSignal, onUsage?: (usage: Usage) => void, onText?: (chunk: string) => void): Promise<{ text: string; usage?: Usage }> {
    const functions = tools.definitions.map((d) => ({ type: "function", function: d }));
    const messages: WireMessage[] = [{ role: "user", content: prompt }];
    let usage: Usage | undefined;
    let shown = false;
    try {
      for (let round = 0; ; round++) {
        const final = round === MAX_TOOL_ROUNDS;
        let fresh = true;
        const pieces = onText && ((chunk: string): void => {
          onText(fresh && shown ? "\n\n" + chunk : chunk);
          fresh = false;
          shown = true;
        });
        const turn = await ask({ model, messages, tools: functions, ...(final ? { tool_choice: "none" } : {}) }, signal, pieces);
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
      if (tools && tools.definitions.length > 0) return runWithTools(model, prompt, tools, signal, onUsage, onText);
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
      return { text: streamed.text, usage: streamed.usage };
    },
  };
}
