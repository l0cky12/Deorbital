/**
 * A stand-in for the `claude` and `codex` commands on a screen run. It finds the relay the way each real CLI does, asks
 * for permission the way each does (Claude's permission prompt tool, Codex's PermissionRequest hook), then makes the
 * calls its plan lists, in order. Everything it was given and everything the relay answered goes to the plan's log.
 *
 * FAKE_CLI_PLAN names a JSON file: { version, log, calls: [{ args, skipPermission?, parallel? }], hang?, unknownOption? }.
 * `hang` waits after the calls, as a CLI thinking, and gives up after 10 seconds so a run that never kills it fails.
 * `slowExit` takes a second to exit after SIGTERM, as a CLI shutting down.
 * `skipPermission` plays a CLI whose own settings allow every tool. `parallel` sends the call alongside the next one.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

type Call = { args: Record<string, unknown>; skipPermission?: boolean; parallel?: boolean };
type Plan = { version: string; log: string; calls: Call[]; hang?: boolean; slowExit?: boolean; unknownOption?: string };

const plan = JSON.parse(readFileSync(process.env.FAKE_CLI_PLAN!, "utf8")) as Plan;
const argv = process.argv.slice(2);
const log = (entry: object) => appendFileSync(plan.log, JSON.stringify(entry) + "\n");
const after = (flag: string): string | undefined => {
  const i = argv.indexOf(flag);
  return i < 0 ? undefined : argv[i + 1];
};

if (argv[0] === "--version") {
  process.stdout.write(`${plan.version} (fake)\n`);
  process.exit(0);
}
if (plan.unknownOption && argv.includes(plan.unknownOption)) {
  process.stderr.write(`error: unknown option '${plan.unknownOption}'\n`);
  process.exit(1);
}

if (plan.slowExit) process.on("SIGTERM", () => setTimeout(() => process.exit(0), 1000));

const codex = argv[0] === "exec";
const stdin = readFileSync(0, "utf8");
log({ kind: "start", pid: process.pid, argv, stdin, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("DEORBITAL") || k.startsWith("MCP"))) });

/** Codex takes `-c key=value` pairs; the value is TOML, and this plan only sends strings that JSON reads. */
const codexConfig = (key: string): string | undefined => {
  for (let i = 0; i < argv.length; i++) if (argv[i] === "-c" && argv[i + 1].startsWith(`${key}=`)) return argv[i + 1].slice(key.length + 1);
  return undefined;
};

let url: string;
let headers: Record<string, string>;
if (codex) {
  url = JSON.parse(codexConfig("mcp_servers.deorbital.url")!);
  headers = { Authorization: `Bearer ${process.env[JSON.parse(codexConfig("mcp_servers.deorbital.bearer_token_env_var")!)]}` };
} else {
  const server = JSON.parse(readFileSync(after("--mcp-config")!, "utf8")).mcpServers.deorbital;
  url = server.url;
  headers = server.headers;
}

log({ kind: "relay", url });

let ids = 0;
async function rpc(method: string, params: unknown): Promise<any> {
  const res = await fetch(url, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++ids, method, params }) });
  const body = await res.json();
  return body.result ?? body.error;
}

/** Ask the way the real CLI asks. False means the CLI would not make the call. */
async function permitted(args: Record<string, unknown>): Promise<boolean> {
  if (codex) {
    const hooks = codexConfig("hooks.PermissionRequest")!;
    const command = JSON.parse(/command=("(?:[^"\\]|\\.)*")/.exec(hooks)![1]) as string;
    const out = spawnSync("sh", ["-c", command], { input: JSON.stringify({ hook_event_name: "PermissionRequest", tool_name: "mcp__deorbital__computer", tool_input: args }) });
    return JSON.parse(out.stdout.toString()).hookSpecificOutput.decision.behavior === "allow";
  }
  const asked = await rpc("tools/call", { name: after("--permission-prompt-tool")!.replace("mcp__deorbital__", ""), arguments: { tool_name: "mcp__deorbital__computer", input: args } });
  return JSON.parse(asked.content[0].text).behavior === "allow";
}

async function call(c: Call): Promise<void> {
  if (!c.skipPermission && !(await permitted(c.args))) return log({ kind: "not_permitted", args: c.args });
  const result = await rpc("tools/call", { name: "computer", arguments: c.args });
  log({ kind: "result", args: c.args, result });
}

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-cli", version: plan.version } });
log({ kind: "tools", tools: (await rpc("tools/list", {})).tools });
for (let i = 0; i < plan.calls.length; i++) {
  const c = plan.calls[i];
  if (c.parallel && plan.calls[i + 1]) {
    await Promise.all([call(c), call(plan.calls[++i])]);
  } else {
    await call(c);
  }
}
if (plan.hang) {
  await new Promise((r) => setTimeout(r, 10_000)); // a run that works kills it long before this
  log({ kind: "never_killed" });
  process.exit(1);
}

if (codex) writeFileSync(after("-o")!, "fake done");
else process.stdout.write(JSON.stringify({ result: "fake done", total_cost_usd: 0.01, usage: { input_tokens: 5, output_tokens: 1 } }));
