import type { DatabaseSync } from "node:sqlite";
import { ACP_RULE, asksForEveryTool, checkTool, getApproval, listRules, resolveApproval, type Risk, type RunSource } from "../approvals/approvals.ts";
import { recordAction, recordApproval, type Outcome } from "../activity/log.ts";
import type { Bot } from "../bots/bots.ts";
import { TOOLS, toolsInScope, type ToolName } from "../bots/tools.ts";
import type { OwnerId } from "../db/owner.ts";
import type { RunRequest, ToolDefinition, ToolSet } from "../providers/types.ts";
import type { Skills } from "../skills/skills.ts";
import type { Mcp, McpTool } from "../mcp/mcp.ts";
import type { DelegationContext, Handoffs } from "../handoff/handoff.ts";
import { createAskUser } from "./ask-user.ts";
import { BROWSER_SPEC, type BrowserRuntime } from "./browser.ts";
import { createDelegateTools, DELEGATE } from "./delegate.ts";
import { createHttpTool, type HttpOptions } from "./http.ts";
import type { Memories } from "../memory/memory.ts";
import { createMemoryTool, MEMORY_SPEC } from "./memory.ts";
import { createRunCommand, MAX_COMMAND_CHARS, MAX_TIMEOUT_SECONDS, RUN_COMMAND, type Shell } from "./run-command.ts";
import { sleep } from "./sleep.ts";
import { fromOutside } from "./untrusted.ts";
import { createWebTools, type WebOptions } from "./web.ts";
import { createWorkspaceFiles } from "./workspace-files.ts";

export type ToolboxOptions = {
  /** The shared skills folder. Without it no bot is offered skills. */
  skills?: Pick<Skills, "list" | "get">;
  web?: WebOptions;
  http?: HttpOptions;
  /** Where the `memory` tool keeps its entries. Without it a bot cannot be given that tool. */
  memories?: Memories;
  /** The MCP servers' tools. Every bot is offered them, except a helper run from a handoff. */
  mcp?: Pick<Mcp, "tools"> & { toolsFor?(owner: OwnerId): readonly McpTool[] };
  /** Where the `delegate` tool hands tasks. Without it no bot is offered that tool. */
  handoffs?: Pick<Handoffs, "helpers" | "start" | "status" | "cancel">;
  /** The headless browser behind the `browser` tool. Without it no bot is offered that tool. */
  browser?: Pick<BrowserRuntime, "available" | "tool">;
  /**
   * The sandbox `startShell` proved works here. Without it no bot is offered `run_command`, and a call to it is refused:
   * nothing ever runs without bubblewrap.
   */
  shell?: Shell;
  /** How often a call waiting for a person's answer rechecks it. */
  approvalPollMs?: number;
  /** How long an `ask_user` question waits for an answer. Default: the same as an approval request. */
  questionTtlMs?: number;
};

/** What every tool module offers: a risk, and a `prepare` that checks input and never acts. */
type Gated = {
  risk: Risk;
  /** The tool name approval rules are kept under, when it is not the name the model calls. */
  ruleTool?: string;
  /** The result comes from outside Deorbital, so the model is told to read it as data and not as orders. */
  untrusted?: boolean;
  /** The call only reads or stops the bot's own handed-over jobs, so a run that asks for every tool does not ask for this. */
  ownJobs?: boolean;
  prepare(raw: unknown): Prepared | Promise<Prepared>;
};

type Prepared =
  | { ok: false }
  | {
      ok: true;
      summary: string;
      run(): unknown;
    };

/** Every tool but `mcp`, which stands for whatever tools the MCP servers offer, so it has no fixed spec. */
type BuiltinTool = Exclude<ToolName, "mcp">;

/** What the model is told about each tool. A table keyed by every ToolName, so a new tool cannot skip it. */
const SPECS: Record<BuiltinTool, Omit<ToolDefinition, "name">> = {
  web_search: {
    description: "Search the web. Returns a list of results with title, url and a snippet.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for." },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "How many results. Default 5." },
      },
      required: ["query"],
    },
  },
  web_browse: {
    description: "Read the text of one web page. Redirects to another host are not followed; ask again for the new address.",
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "The full address, starting with https:// or http://." } },
      required: ["url"],
    },
  },
  http_request: {
    description: "Make an HTTP request to an API. Redirects are not followed. Returns the status, headers and body text.",
    parameters: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] },
        url: { type: "string", description: "The full address, starting with https:// or http://." },
        headers: { type: "object", additionalProperties: { type: "string" } },
        body: { type: "string", description: "Request body as text. Not allowed for GET and HEAD." },
      },
      required: ["method", "url"],
    },
  },
  memory: MEMORY_SPEC,
  browser: BROWSER_SPEC,
  workspace_files: {
    description:
      "Read, write or list files in your own workspace folder. Paths are relative to it. " +
      "Read and write return the file's version. Pass it back on your next write to that file, and the write is refused if the file changed since, so you do not undo a change another reply made after your read.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["read", "write", "list"] },
        path: { type: "string", description: "A path inside the workspace. For list, defaults to the workspace root." },
        content: { type: "string", description: "The new file content. Only for write." },
        version: { type: "string", description: "Only for write. The version your last read or write of this file returned." },
      },
      required: ["op"],
    },
  },
  run_command: {
    description:
      `Run one shell command (sh -c) in your workspace folder, which is its working directory and home. It runs in a sandbox with no network, ` +
      `and it can see only your workspace and read-only system programs, so nothing outside the workspace can be read or changed. ` +
      `Your owner approves every command first. Returns the exit code, whether it timed out, and its output, cut at 64 KB per stream.`,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", maxLength: MAX_COMMAND_CHARS, description: "The command, as you would type it in a shell." },
        timeout_seconds: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_SECONDS, description: "How long it may run before it is killed. Default 60." },
      },
      required: ["command"],
    },
  },
  ask_user: {
    description:
      "Ask your owner a question when you would otherwise have to guess, and wait for their answer. Give 2 to 6 short options. Returns the option they picked.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question, in plain words." },
        options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 6, description: "The answers they can pick from." },
      },
      required: ["question", "options"],
    },
  },
  delegate: {
    description: "Hand one small task to another bot and get a job id back at once.",
    parameters: {
      type: "object",
      properties: { bot: { type: "string" }, task: { type: "string" } },
      required: ["bot", "task"],
    },
  },
};

/**
 * Whether a bot running as a helper may use each tool. A table keyed by every ToolName, so a new tool must
 * decide. A tool that can create a schedule must be false: a helper does not. `delegate` is true because a helper may hand a
 * part on, one level deeper, until the depth cap stops it. `forBot` offers it only to a helper that has a `delegation` to hand on from.
 */
const HELPER_ALLOWED: Record<ToolName, boolean> = {
  web_search: true,
  web_browse: true,
  http_request: true,
  workspace_files: true,
  ask_user: true,
  memory: true,
  delegate: true,
  run_command: false, // a helper acts on a task another bot wrote
  browser: false,
  mcp: false,
};

export const USE_SKILL = "use_skill";
const MAX_MCP_CHARS = 30_000;

/** The tools that hand the model text somebody else wrote. */
const UNTRUSTED_TOOLS: readonly BuiltinTool[] = ["web_search", "web_browse", "http_request", RUN_COMMAND];

/** Why a call did not run, as the approval layer decided it. */
type Stopped = Extract<Outcome, "blocked" | "denied" | "timed_out">;

const refused = (reason: string, message: string): string => JSON.stringify({ ok: false, reason, message });

/**
 * Turns a bot's tools (every tool in `TOOLS`) into the `ToolSet` a provider offers its model. Every call goes through the
 * approval layer before it runs: an `allow` rule runs it, a `block` rule or a denied or unanswered request
 * refuses it, and a request that needs a person holds the call until they answer or it times out.
 */
export function createToolbox(db: DatabaseSync, opts: ToolboxOptions = {}) {
  const { approvalPollMs = 500 } = opts;
  const web = createWebTools(opts.web);
  const http = createHttpTool(opts.http);
  // The app's own API listens on 127.0.0.1 by default. A run that asks for every tool (a woken run or a helper) gets HTTP
  // that reaches only public addresses, so one approved call cannot create a schedule or change a rule through it.
  const publicHttp = opts.http?.allowPrivateNetworks ? createHttpTool({ ...opts.http, allowPrivateNetworks: false }) : http;
  const skills = opts.skills;

  /**
   * One tool serves every skill in the folder. Its description carries each skill's name and
   * description, so the model always knows what exists. A skill's instructions are read only when it is used.
   */
  function skillTool(enabled: { name: string; description: string }[], skillStore: Pick<Skills, "get">): { definition: ToolDefinition; gated: Gated } {
    const names = enabled.map((s) => s.name);
    return {
      definition: {
        name: USE_SKILL,
        description: `Load the full instructions of one of your skills, then follow them. Your skills:\n${enabled.map((s) => `- ${s.name}: ${s.description}`).join("\n")}`,
        parameters: { type: "object", properties: { name: { type: "string", enum: names } }, required: ["name"] },
      },
      gated: {
        risk: "local", // reads one reviewed file from the skills folder and changes nothing
        prepare(raw) {
          const name = typeof raw === "object" && raw !== null ? (raw as { name?: unknown }).name : undefined;
          if (typeof name !== "string" || !names.includes(name)) return { ok: false, reason: "invalid_input", message: `name must be one of: ${names.join(", ")}` } as { ok: false };
          return {
            ok: true,
            summary: `Load skill "${name}"`,
            run() {
              const skill = skillStore.get(name);
              return skill ? { ok: true, name, instructions: skill.body } : { ok: false, reason: "not_found", message: `skill ${name} is no longer available` };
            },
          };
        },
      },
    };
  }

  function implementation(name: BuiltinTool, bot: Pick<Bot, "id" | "workspacePath">, owner: OwnerId, source: RunSource, signal?: AbortSignal): Gated {
    switch (name) {
      case "web_search":
        return web.search;
      case "web_browse":
        return web.browse;
      case "http_request":
        return asksForEveryTool(source) ? publicHttp : http;
      case "workspace_files":
        return createWorkspaceFiles({ workspace: bot.workspacePath });
      case "ask_user":
        return createAskUser(db, { ownerId: owner, botId: bot.id, ttlMs: opts.questionTtlMs, pollMs: approvalPollMs, signal });
      case "run_command": {
        if (!opts.shell) throw new Error("the run_command tool needs ToolboxOptions.shell");
        return createRunCommand({ shell: opts.shell, workspace: bot.workspacePath, signal });
      }
      case "memory": {
        if (!opts.memories) throw new Error("the memory tool needs ToolboxOptions.memories");
        return createMemoryTool(opts.memories, owner, bot.id);
      }
      case "browser": {
        if (!opts.browser) throw new Error("the browser tool needs ToolboxOptions.browser");
        return opts.browser.tool(bot.id);
      }
      case "delegate":
        throw new Error("the delegate tool is built per turn, not here");
      default: {
        const unhandled: never = name;
        throw new Error(`no implementation for tool ${unhandled}`);
      }
    }
  }

  /**
   * An MCP server can do anything its program can, and we cannot see what, so every call is `irreversible`
   * and waits for a person by default. The rule lives under `mcp`, the grant, so one setting covers the lot.
   * The person sees the server, the tool and the arguments before anything runs.
   */
  function mcpTool(t: McpTool, signal?: AbortSignal): Gated {
    return {
      risk: "irreversible",
      ruleTool: "mcp",
      untrusted: true,
      prepare(raw) {
        if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
          return { ok: false, reason: "invalid_input", message: "arguments must be an object" } as { ok: false };
        }
        const args = (raw ?? {}) as Record<string, unknown>;
        const shown = JSON.stringify(args);
        return {
          ok: true,
          summary: `MCP server "${t.server}": run ${t.tool} with ${shown.length > 400 ? `${shown.slice(0, 400)}… (${shown.length} characters)` : shown}`,
          async run() {
            const out = await t.call(args, signal);
            return out.isError ? { ok: false, reason: "mcp_error", message: out.text.slice(0, MAX_MCP_CHARS) } : { ok: true, content: out.text.slice(0, MAX_MCP_CHARS), truncated: out.text.length > MAX_MCP_CHARS };
          },
        };
      },
    };
  }

  /**
   * The approval layer for one call. The rule or risk decides, and a call that needs a person waits here until they answer or
   * the request times out. A stopped `signal` denies the request, so a late Approve cannot act, and rejects. A `block` rule
   * set while the card waited still blocks. Every outcome but `allow` is logged here; the caller logs what running it did.
   */
  async function decide(
    { action, risk, summary, requireApproval, ...subject }: { ownerId: OwnerId; botId: string; tool: string; action: string; risk: Risk; summary: string; requireApproval: boolean },
    signal: AbortSignal | undefined,
  ): Promise<"allow" | Stopped> {
    const stop = (outcome: Stopped): Stopped => {
      recordAction(db, { ...subject, action, detail: { summary, outcome } });
      return outcome;
    };
    const verdict = checkTool(db, { ...subject, risk, summary, requireApproval });
    if (verdict.outcome === "block") return stop("blocked");
    if (verdict.outcome === "allow") return "allow";
    const answer = (): string | undefined => getApproval(db, { ownerId: subject.ownerId, id: verdict.approvalId })?.status;
    let status = answer();
    try {
      while (status === "pending") {
        await sleep(approvalPollMs, signal);
        status = answer();
      }
    } catch (err) {
      // Nobody waits for this call any more: close its card, so a late approval cannot send it.
      resolveApproval(db, { ownerId: subject.ownerId, id: verdict.approvalId, decision: "denied" });
      throw err;
    }
    recordApproval(db, { ...subject, action, decision: status === "approved" ? "approved" : "denied", detail: { summary, status } });
    if (status === "timed_out") return stop("timed_out");
    if (status !== "approved") return stop("denied");
    if (listRules(db, { ownerId: subject.ownerId, botId: subject.botId }).get(subject.tool) === "block") return stop("blocked"); // set while the card waited
    return "allow";
  }

  /**
   * What a run's ACP tool is asked before it acts on its own tools: one card per request, filed under the `acp` rule with the
   * `shell` risk, so no `allow` rule skips the card and only `block` refuses it unasked. Only a chat run gets one. Any other
   * source gets undefined, and the driver refuses every request.
   */
  function approverFor(owner: OwnerId, bot: Pick<Bot, "id">, source: RunSource): RunRequest["approve"] {
    if (source !== "chat") return undefined;
    return async (ask, signal) => {
      const summary = [`The tool asks to: ${ask.summary}`, ...(ask.kind ? [`Kind: ${ask.kind}`] : []), ...(ask.paths.length > 0 ? [`Files: ${ask.paths.join(", ")}`] : [])].join("\n");
      const decision = await decide({ ownerId: owner, botId: bot.id, tool: ACP_RULE, action: ACP_RULE, risk: "shell", summary, requireApproval: false }, signal);
      return decision === "allow";
    };
  }

  return {
    approverFor,

    /**
     * The bot's tools for one turn, or undefined if it has none. `signal` ends any wait for an answer.
     * `memory: false` leaves the memory tool out, for a chat the owner turned memory off in.
     * `source` is where the run came from, and decides whether even a tool set to `allow` waits for an answer.
     * A `handoff` run is a bot another bot handed a task: it gets only the tools in `HELPER_ALLOWED`.
     * `conversationId` is the chat the turn runs in, where a finished job's result is sent. `delegation` is the job a helper run
     * is, so what it hands on goes one level deeper.
     * The bot's `toolScope` is applied here, once: a tool outside it is not offered, and a call to it is refused by the lookup in `call`.
     */
    forBot(
      owner: OwnerId,
      bot: Pick<Bot, "id" | "name" | "tools" | "toolScope" | "workspacePath">,
      signal: AbortSignal | undefined,
      turn: { memory?: boolean; source: RunSource; conversationId?: string; delegation?: DelegationContext },
    ): ToolSet | undefined {
      const helper = turn.source === "handoff";
      const inScope = toolsInScope(bot.toolScope);
      const peers = opts.handoffs ? opts.handoffs.helpers(owner, bot) : [];
      const delegates = peers.length > 0 && (!helper || turn.delegation) ? createDelegateTools(opts.handoffs!, peers, { owner, bot, conversationId: turn.conversationId, parent: turn.delegation, signal }) : undefined;
      const usable = TOOLS.filter(
        (name): name is BuiltinTool =>
          name !== "mcp" && (name !== "memory" || (turn.memory !== false && opts.memories !== undefined)) && (!helper || HELPER_ALLOWED[name]) && (name !== DELEGATE || delegates !== undefined) && (name !== RUN_COMMAND || opts.shell !== undefined) && (name !== "browser" || opts.browser?.available() === true),
      );
      const tools = usable.filter((name) => inScope.includes(name));
      const allMcp = !helper || HELPER_ALLOWED.mcp ? (opts.mcp?.toolsFor?.(owner) ?? opts.mcp?.tools ?? []) : [];
      const mcpTools = inScope.includes("mcp") ? allMcp : [];
      const withheld = new Set<string>([...usable.filter((name) => !tools.includes(name)), ...(inScope.includes("mcp") ? [] : allMcp.map((t) => t.name))]);
      const enabled = skills && inScope.length > 0 ? skills.list() : []; // a bot allowed no tools gets no skill tool either
      if (tools.length === 0 && enabled.length === 0 && mcpTools.length === 0) return undefined;
      const granted = new Map(
        tools
          .filter((name) => name !== DELEGATE)
          .map((name) => {
            const impl = implementation(name, bot, owner, turn.source, signal);
            return [name as string, UNTRUSTED_TOOLS.includes(name) ? { ...impl, untrusted: true } : impl];
          }),
      );
      if (delegates && tools.includes(DELEGATE)) for (const d of delegates) granted.set(d.definition.name, d.gated);
      const skill = enabled.length > 0 ? skillTool(enabled, skills!) : undefined;
      if (skill) granted.set(USE_SKILL, skill.gated);
      for (const t of mcpTools) granted.set(t.name, mcpTool(t, signal));

      async function call(name: string, args: unknown): Promise<string> {
        const tool = granted.get(name);
        if (!tool) return withheld.has(name) ? refused("not_allowed", `your owner has not allowed you to use ${name}`) : refused("unknown_tool", `you have no tool named ${name}`);
        const pending = tool.prepare(args);
        const prepared = pending instanceof Promise ? await pending : pending;
        if (!prepared.ok) return JSON.stringify(prepared);

        const subject = { ownerId: owner, botId: bot.id, tool: tool.ruleTool ?? name };
        const decision = await decide(
          { ...subject, action: name, risk: tool.risk, summary: prepared.summary, requireApproval: asksForEveryTool(turn.source) && !tool.ownJobs },
          signal,
        );
        if (decision === "blocked") return refused("blocked", "your owner does not allow this tool");
        if (decision === "timed_out") return refused("timed_out", "nobody answered the approval request in time, so the call did not run");
        if (decision === "denied") return refused("denied", "your owner denied this call");

        const log = (outcome: Outcome): void => {
          recordAction(db, { ...subject, action: name, detail: { summary: prepared.summary, outcome } });
        };
        try {
          const result = await prepared.run();
          log("ran");
          return JSON.stringify(tool.untrusted ? fromOutside(result) : result);
        } catch (err) {
          console.error(`tool ${name} failed:`, err); // a bug in a tool: keep the detail here, not in the prompt
          log("failed");
          return refused("tool_error", "the tool failed unexpectedly");
        }
      }

      return {
        definitions: [
          ...tools.flatMap((name) => (name === DELEGATE ? delegates!.map((d) => d.definition) : [{ name, ...SPECS[name] }])),
          ...(skill ? [skill.definition] : []),
          ...mcpTools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema })),
        ],
        call,
      };
    },
  };
}

export type Toolbox = ReturnType<typeof createToolbox>;
