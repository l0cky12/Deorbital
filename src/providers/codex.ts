import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "./process.ts";
import { RELAY_SERVER, RELAY_TOOL, screenTools, type Relay } from "./relay.ts";
import { runOnScreen } from "./screen-cli.ts";
import { isRecord, type Driver, type ModelInfo, type RunResult } from "./types.ts";

const effortNames = (v: unknown): string[] =>
  Array.isArray(v) ? v.flatMap((l) => (isRecord(l) && typeof l.effort === "string" ? [l.effort] : [])) : [];

/** Turn `codex debug models` output into the shared shape. A model Codex hides from its own picker has `listed: false`. */
export function parseModels(body: unknown): ModelInfo[] {
  if (!isRecord(body) || !Array.isArray(body.models)) throw new Error("codex model catalog has no models list");
  return body.models.flatMap((m): ModelInfo[] => {
    if (!isRecord(m) || typeof m.slug !== "string") return [];
    return [
      {
        id: m.slug,
        name: typeof m.display_name === "string" ? m.display_name : m.slug,
        contextLength: typeof m.context_window === "number" ? m.context_window : null,
        listed: m.visibility === "list",
        efforts: effortNames(m.supported_reasoning_levels),
        defaultEffort: typeof m.default_reasoning_level === "string" ? m.default_reasoning_level : null,
      },
    ];
  });
}

/** The Codex version the screen route was tested on. */
export const CODEX_TESTED = "0.173.0";

/**
 * Codex features a screen run switches off: running commands, its own computer and browser control, connectors and
 * plugins, and reading local images. With them off, `codex exec` 0.173.0 offers its model the relay's computer tool,
 * the MCP resource tools (on the relay, which has none), and request_user_input. Some models also get a JavaScript
 * `exec` tool and sub-agent tools that no flag removes; that `exec` has no file system or network, and both reach the
 * laptop only through the relay.
 */
export const CODEX_LOCKED = ["shell_tool", "unified_exec", "computer_use", "browser_use", "browser_use_external", "in_app_browser", "apps", "plugins", "view_image"];

/** The relay's token reaches Codex in this variable, not on the command line, where other users could read it. */
const TOKEN_VARIABLE = "DEORBITAL_RELAY_TOKEN";

/** How long Codex waits for one relay call: the owner's approval can take its full 15 minutes. */
const TOOL_TIMEOUT_SECONDS = 20 * 60;

/**
 * The PermissionRequest hook: Codex asks it before every MCP call. It allows the relay's computer tool, whose owner
 * approval comes after, and denies everything else.
 */
const PERMISSION_HOOK = `let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => {
  let name;
  try { name = JSON.parse(input).tool_name; } catch {}
  const decision = name === ${JSON.stringify(RELAY_TOOL)} ? { behavior: "allow" } : { behavior: "deny", message: "Deorbital allows only its computer tool on this run." };
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } }));
});
`;

/** A TOML basic string. JSON's escapes are valid TOML. */
const toml = (s: string): string => JSON.stringify(s);

/**
 * The flags for a screen run. Codex loads neither the user's config.toml nor their rules, keeps no session, and runs
 * with the features in CODEX_LOCKED and web search off. Its MCP server is the relay alone, and its only hook is the
 * PermissionRequest hook above, trusted for this run only.
 */
async function screenArgs(relay: Relay, dir: string): Promise<string[]> {
  const hook = join(dir, "permission.mjs");
  await writeFile(hook, PERMISSION_HOOK, { mode: 0o600 });
  const server = `mcp_servers.${RELAY_SERVER}`;
  return [
    "--ignore-user-config",
    "--ignore-rules",
    "--ephemeral",
    "--skip-git-repo-check",
    ...["--sandbox", "read-only"],
    ...CODEX_LOCKED.flatMap((f) => ["--disable", f]),
    ...["-c", 'web_search="disabled"'],
    ...["-c", `${server}.url=${toml(relay.url)}`],
    ...["-c", `${server}.bearer_token_env_var=${toml(TOKEN_VARIABLE)}`],
    ...["-c", `${server}.tool_timeout_sec=${TOOL_TIMEOUT_SECONDS}`],
    ...["-c", `hooks.PermissionRequest=[{hooks=[{type="command",command=${toml(`"${process.execPath}" "${hook}"`)}}]}]`],
    "--dangerously-bypass-hook-trust",
  ];
}

/**
 * Runs `codex exec`. Only the model and the output file are set. Sandbox, approvals and the git-repo check
 * stay entirely with the CLI and the user's own Codex config, except on a run with the computer tool.
 */
export function codexDriver(command = "codex"): Driver {
  const cli = { name: "Codex", command, tested: CODEX_TESTED };
  return {
    async listModels(signal) {
      const { stdout } = await runProcess(command, ["debug", "models"], { signal });
      return parseModels(JSON.parse(stdout));
    },
    async run({ model, prompt, cwd, signal, onText, tools }) {
      const screen = screenTools(tools);
      const exec = async (dir: string, args: string[], opts: { signal?: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<RunResult> => {
        const answerFile = join(dir, "answer.txt");
        await runProcess(command, ["exec", "-m", model, "-o", answerFile, ...args], { stdin: prompt, cwd, ...opts });
        const text = await readFile(answerFile, "utf8").catch(() => "");
        if (text === "") throw new Error("codex finished without a final message");
        return { text };
      };
      let result: RunResult;
      if (screen) {
        // No await before this: the run holds the laptop from its first moment, so the kill switch cannot miss it.
        result = await runOnScreen(cli, screen, { signal, permissionTool: false }, async (relay, dir, stop) =>
          exec(dir, await screenArgs(relay, dir), { signal: stop, env: { ...process.env, [TOKEN_VARIABLE]: relay.token } }),
        );
      } else {
        const dir = await mkdtemp(join(tmpdir(), "deorbital-codex-"));
        try {
          result = await exec(dir, [], { signal });
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
      onText?.(result.text);
      return result;
    },
  };
}
