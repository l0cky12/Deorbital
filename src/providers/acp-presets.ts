import type { AcpLaunch } from "../vault/vault.ts";

/** An agent Deorbital knows how to start. `command` is run from the machine's PATH, so the owner installs the tool first. */
export type AcpPreset = { id: string; name: string; command: string; args: string[]; keyEnv: string | null };

/**
 * The agents offered by name. Each launch line is the one the agent's own documentation or the ACP registry
 * (cdn.agentclientprotocol.com/registry) gives for running it over stdio. Pi and the community DeepSeek adapter ship as a
 * separate adapter package, so those two start through `npx` at the registry's pinned version.
 * `keyEnv` is the variable the tool reads an API key from, for an owner who prefers a key to the tool's own sign-in.
 */
export const ACP_PRESETS: readonly AcpPreset[] = [
  { id: "opencode", name: "OpenCode", command: "opencode", args: ["acp"], keyEnv: null },
  { id: "grok", name: "Grok", command: "grok", args: ["agent", "stdio"], keyEnv: null },
  { id: "hermes", name: "Hermes", command: "hermes", args: ["acp"], keyEnv: null },
  { id: "gemini", name: "Gemini", command: "gemini", args: ["--acp"], keyEnv: "GEMINI_API_KEY" },
  { id: "cursor", name: "Cursor", command: "cursor-agent", args: ["acp"], keyEnv: "CURSOR_API_KEY" },
  { id: "pi", name: "Pi", command: "npx", args: ["-y", "pi-acp@0.0.35"], keyEnv: null },
  { id: "muse", name: "Muse", command: "muse", args: ["acp"], keyEnv: null },
  { id: "deepseek", name: "DeepSeek", command: "dsh", args: ["--profile", "acp"], keyEnv: "DEEPSEEK_API_KEY" },
  { id: "kimi", name: "Kimi", command: "kimi", args: ["acp"], keyEnv: null },
  { id: "copilot", name: "GitHub Copilot", command: "copilot", args: ["--acp"], keyEnv: null },
];

export const presetById = (id: string): AcpPreset | undefined => ACP_PRESETS.find((p) => p.id === id);

export const launchOf = (p: Pick<AcpPreset, "command" | "args" | "keyEnv">): AcpLaunch => ({ command: p.command, args: [...p.args], keyEnv: p.keyEnv });
