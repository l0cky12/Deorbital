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

export function openRouterDriver({ apiKey, baseUrl = OPENROUTER_BASE_URL, fetch: doFetch = fetch }: OpenRouterOptions): Driver {
  async function call(path: string, init: RequestInit): Promise<unknown> {
    const res = await doFetch(`${baseUrl}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    });
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const message = isRecord(body) && isRecord(body.error) ? String(body.error.message) : res.statusText;
      throw new Error(`OpenRouter ${res.status}: ${message}`);
    }
    return body;
  }

  return {
    async listModels(signal) {
      return parseModels(await call("/models", { method: "GET", signal }));
    },
    async run({ model, prompt, signal }) {
      const body = JSON.stringify({ model, messages: [{ role: "user", content: prompt }] });
      return { text: parseReply(await call("/chat/completions", { method: "POST", body, signal })) };
    },
  };
}
