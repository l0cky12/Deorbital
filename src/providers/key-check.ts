import { KeyRejected } from "./openrouter.ts";

export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const OPENAI_BASE_URL = "https://api.openai.com";

export type KeyCheckOptions = { anthropicBaseUrl?: string; openaiBaseUrl?: string; fetch?: typeof fetch };

/** What a key for each tool looks like. A paste that is not one of these never leaves the machine. */
const SHAPES = {
  claude_cli: { name: "Anthropic", shape: /^sk-ant-[A-Za-z0-9_-]{16,}$/, example: "sk-ant-..." },
  codex_cli: { name: "OpenAI", shape: /^sk-(?!ant-)[A-Za-z0-9_-]{16,}$/, example: "sk-..." },
} as const;

/**
 * Check a key for the Claude or Codex CLI before it is stored: its shape first, then the provider's own model list, which
 * answers 401 for a bad key, costs nothing, and runs no model. That is the same kind of check OpenRouter's `/key` call is,
 * and it needs neither CLI installed. Rejects with KeyRejected for a key the provider refuses or one that has the wrong
 * shape, and with a plain Error when the provider cannot say.
 */
export async function checkCliKey(
  kind: keyof typeof SHAPES,
  apiKey: string,
  { anthropicBaseUrl = ANTHROPIC_BASE_URL, openaiBaseUrl = OPENAI_BASE_URL, fetch: doFetch = fetch }: KeyCheckOptions = {},
  signal?: AbortSignal,
): Promise<void> {
  const { name, shape, example } = SHAPES[kind];
  if (!shape.test(apiKey)) throw new KeyRejected(`This does not look like an ${name} API key (it starts with ${example})`);
  const res =
    kind === "claude_cli"
      ? await doFetch(`${anthropicBaseUrl}/v1/models?limit=1`, { headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, signal })
      : await doFetch(`${openaiBaseUrl}/v1/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal });
  await res.body?.cancel();
  if (res.status === 401 || res.status === 403) throw new KeyRejected(`${name} did not accept this key (${res.status})`);
  if (!res.ok) throw new Error(`${name} answered ${res.status} when the key was checked`);
}
