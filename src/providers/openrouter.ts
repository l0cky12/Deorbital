import { isRecord, type Driver, type ModelInfo } from "./types.ts";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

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
      },
    ];
  });
}

function parseReply(body: unknown): string {
  if (isRecord(body) && isRecord(body.error)) throw new Error(`OpenRouter error: ${String(body.error.message)}`);
  const choice = isRecord(body) && Array.isArray(body.choices) ? body.choices[0] : undefined;
  const content = isRecord(choice) && isRecord(choice.message) ? choice.message.content : undefined;
  if (typeof content !== "string") throw new Error("OpenRouter reply has no text");
  return content;
}

/** Read an OpenRouter server-sent-events stream, passing each piece of text to `onText`. Returns all of it. */
async function readStream(res: Response, onText: (chunk: string) => void): Promise<string> {
  const decoder = new TextDecoder();
  let pending = "";
  let text = "";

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
  return text;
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
      throw new Error(`OpenRouter ${res.status}: ${message}`);
    }
    return res;
  }

  const call = async (path: string, init: RequestInit): Promise<unknown> =>
    (await request(path, init)).json().catch(() => undefined);

  return {
    async listModels(signal) {
      return parseModels(await call("/models", { method: "GET", signal }));
    },
    async run({ model, prompt, signal, onText }) {
      const messages = [{ role: "user", content: prompt }];
      if (!onText) {
        const body = JSON.stringify({ model, messages });
        return { text: parseReply(await call("/chat/completions", { method: "POST", body, signal })) };
      }
      const body = JSON.stringify({ model, messages, stream: true });
      const res = await request("/chat/completions", { method: "POST", body, signal });
      if (res.headers.get("content-type")?.includes("application/json")) {
        const text = parseReply(await res.json()); // some failures arrive as a plain JSON body with status 200
        onText(text);
        return { text };
      }
      const text = await readStream(res, onText);
      if (text === "") throw new Error("OpenRouter reply has no text");
      return { text };
    },
  };
}
