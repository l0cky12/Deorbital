import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runProcess } from "./process.ts";
import { PERMISSION_TOOL, RELAY_SERVER, screenTools, type Relay } from "./relay.ts";
import { runOnScreen } from "./screen-cli.ts";
import { isRecord, type Driver, type ModelInfo, type RunResult, type Usage } from "./types.ts";

/**
 * Claude Code has no command that lists models, but `--model` takes these aliases and resolves each to the
 * latest model of that family. A full model name also works if a bot stores one.
 */
const ALIASES: ModelInfo[] = [
  { id: "opus", name: "Claude Opus (latest)", contextLength: null },
  { id: "sonnet", name: "Claude Sonnet (latest)", contextLength: null },
  { id: "haiku", name: "Claude Haiku (latest)", contextLength: null },
];

/** The Claude Code version the screen route was tested on. `--permission-prompt-tool` is not in `--help`. */
export const CLAUDE_TESTED = "2.1.334";

/** How long Claude Code waits for one relay call: the owner's approval can take its full 15 minutes. */
const TOOL_TIMEOUT_MS = 20 * 60_000;

/** The CLI reports the run's cost in dollars and its tokens in `usage`. Cached input tokens count as input. */
function claudeUsage(out: Record<string, unknown>): Usage | undefined {
  const tokens = isRecord(out.usage) ? out.usage : {};
  const n = (v: unknown): number | null => (typeof v === "number" && v >= 0 ? v : null);
  const input = [tokens.input_tokens, tokens.cache_creation_input_tokens, tokens.cache_read_input_tokens].map(n);
  const usage: Usage = {
    inputTokens: input.every((v) => v === null) ? null : input.reduce<number>((sum, v) => sum + (v ?? 0), 0),
    outputTokens: n(tokens.output_tokens),
    costUsd: n(out.total_cost_usd),
  };
  return usage.inputTokens === null && usage.outputTokens === null && usage.costUsd === null ? undefined : usage;
}

function parseResult(stdout: string): RunResult {
  const out: unknown = JSON.parse(stdout);
  if (!isRecord(out) || typeof out.result !== "string") throw new Error("claude returned no result text");
  if (out.is_error === true) throw new Error(`claude reported an error: ${out.result}`);
  return { text: out.result, usage: claudeUsage(out) };
}

/**
 * The flags for a screen run. Claude Code loads none of the user's settings, MCP servers, hooks, plugins, skills or
 * memory, keeps no session, and has no built-in tools. Its only tool is the relay's computer tool, and it asks the
 * relay's permission tool before each call, which allows that tool and nothing else.
 */
async function screenArgs(relay: Relay, dir: string): Promise<string[]> {
  const mcpConfig = join(dir, "mcp.json");
  const server = { type: "http", url: relay.url, headers: { Authorization: `Bearer ${relay.token}` } };
  await writeFile(mcpConfig, JSON.stringify({ mcpServers: { [RELAY_SERVER]: server } }), { mode: 0o600 });
  return [
    ...["--tools", ""],
    ...["--setting-sources", ""],
    ...["--settings", JSON.stringify({ autoMemoryEnabled: false })],
    "--strict-mcp-config",
    ...["--mcp-config", mcpConfig],
    ...["--permission-prompt-tool", `mcp__${RELAY_SERVER}__${PERMISSION_TOOL}`],
    "--no-session-persistence",
    "--disable-slash-commands",
  ];
}

/**
 * Runs `claude -p`. Only the model and output format are set. Permissions, tools and sandboxing stay
 * entirely with the CLI and the user's own Claude Code settings, except on a run with the computer tool.
 */
export function claudeDriver(command = "claude"): Driver {
  const cli = { name: "Claude Code", command, tested: CLAUDE_TESTED };
  return {
    listModels: async () => ALIASES,
    async run({ model, prompt, cwd, signal, onText, tools }) {
      const base = ["-p", "--output-format", "json", "--model", model];
      const screen = screenTools(tools);
      const result = screen
        ? await runOnScreen(cli, screen, { signal, permissionTool: true }, async (relay, dir, stop) => {
            const { stdout } = await runProcess(command, [...base, ...(await screenArgs(relay, dir))], {
              stdin: prompt,
              cwd,
              signal: stop,
              env: { ...process.env, MCP_TOOL_TIMEOUT: String(TOOL_TIMEOUT_MS) },
            });
            return parseResult(stdout);
          })
        : parseResult((await runProcess(command, base, { stdin: prompt, cwd, signal })).stdout);
      onText?.(result.text);
      return result;
    },
  };
}
