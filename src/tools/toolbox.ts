import type { DatabaseSync } from "node:sqlite";
import { asksForEveryTool, checkTool, getApproval, listRules, resolveApproval, type Risk, type RunSource } from "../approvals/approvals.ts";
import { recordAction, recordApproval, type Outcome } from "../activity/log.ts";
import type { Bot } from "../bots/bots.ts";
import { grantedTools, type ToolName } from "../bots/tools.ts";
import type { OwnerId } from "../db/owner.ts";
import type { ToolDefinition, ToolSet } from "../providers/types.ts";
import type { Skills } from "../skills/skills.ts";
import type { Mcp, McpTool } from "../mcp/mcp.ts";
import type { Handoffs } from "../handoff/handoff.ts";
import { createAskUser } from "./ask-user.ts";
import { COMPUTER_TOOL } from "../devices/link.ts";
import { createComputerTool, type ComputerDeps } from "./computer.ts";
import { createDelegateTool, DELEGATE } from "./delegate.ts";
import { createHttpTool, type HttpOptions } from "./http.ts";
import type { Memories } from "../memory/memory.ts";
import { createMemoryTool, MEMORY_SPEC } from "./memory.ts";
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
  handoffs?: Pick<Handoffs, "helpers" | "delegate">;
  /** How often a call waiting for a person's answer rechecks it. */
  approvalPollMs?: number;
  /** How long an `ask_user` question waits for an answer. Default: the same as an approval request. */
  questionTtlMs?: number;
  /** The paired laptops and the link to them. Without it no bot is offered the `computer` tool. */
  computer?: Omit<ComputerDeps, "db">;
};

/** What every tool module offers: a risk, and a `prepare` that checks input and never acts. */
type Gated = {
  risk: Risk;
  /** The tool name approval rules are kept under, when it is not the name the model calls. */
  ruleTool?: string;
  /** The result comes from outside Deorbital, so the model is told to read it as data and not as orders. */
  untrusted?: boolean;
  /** Every call waits for a person, even under an `allow` rule. A `block` rule still blocks. */
  alwaysAsk?: boolean;
  prepare(raw: unknown): Prepared | Promise<Prepared>;
};

type Prepared =
  | { ok: false }
  | {
      ok: true;
      summary: string;
      /** What the approval card shows besides the summary. */
      approval?: unknown;
      /** The owner's earlier answer in this run covers this call, so no card is shown. A `block` rule still blocks. */
      covered?: boolean;
      /** `cancel` is the caller giving up on the call; a tool that can stop part way listens to it. */
      run(cancel?: AbortSignal): unknown;
      /** Fields the activity entry keeps besides the summary, read once the call ended. An `outcome` here replaces the toolbox's. */
      logged?(): Record<string, unknown>;
    };

/**
 * Every tool but `mcp`, which stands for whatever tools the MCP servers offer, and `computer`, whose definition
 * depends on the bot's model and laptop. Neither has a fixed spec.
 */
type BuiltinTool = Exclude<ToolName, "mcp" | "computer">;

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
  workspace_files: {
    description: "Read, write or list files in your own workspace folder. Paths are relative to it.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["read", "write", "list"] },
        path: { type: "string", description: "A path inside the workspace. For list, defaults to the workspace root." },
        content: { type: "string", description: "The new file content. Only for write." },
      },
      required: ["op"],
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
    description: "Hand one small task to another bot and wait for its short summary.",
    parameters: {
      type: "object",
      properties: { bot: { type: "string" }, task: { type: "string" } },
      required: ["bot", "task"],
    },
  },
};

/**
 * Whether a bot running as a helper may use each tool. A table keyed by every ToolName, so a new tool must
 * decide. A tool that can hand a task on or create a schedule must be false: a helper does neither.
 */
const HELPER_ALLOWED: Record<ToolName, boolean> = {
  web_search: true,
  web_browse: true,
  http_request: true,
  workspace_files: true,
  ask_user: true,
  memory: true,
  delegate: false,
  mcp: false,
  computer: false,
};

export const USE_SKILL = "use_skill";
const MAX_MCP_CHARS = 30_000;

/** The tools that hand the model text somebody else wrote. */
const UNTRUSTED_TOOLS: readonly BuiltinTool[] = ["web_search", "web_browse", "http_request"];

const refused = (reason: string, message: string): string => JSON.stringify({ ok: false, reason, message });

/**
 * Turns a bot's tools (every tool but `computer`, plus `computer` when it is switched on) into the `ToolSet` a provider offers its model. Every call goes through the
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
      case "memory": {
        if (!opts.memories) throw new Error("the memory tool needs ToolboxOptions.memories");
        return createMemoryTool(opts.memories, owner, bot.id);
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

  return {
    /**
     * The bot's tools for one turn, or undefined if it has none. `signal` ends any wait for an answer.
     * `memory: false` leaves the memory tool out, for a chat the owner turned memory off in.
     * `source` is where the run came from, and decides whether even a tool set to `allow` waits for an answer.
     * A `handoff` run is a bot another bot handed a task: it gets only the tools in `HELPER_ALLOWED`.
     */
    forBot(
      owner: OwnerId,
      bot: Pick<Bot, "id" | "name" | "tools" | "workspacePath" | "selection" | "computer">,
      signal: AbortSignal | undefined,
      turn: { memory?: boolean; source: RunSource },
    ): ToolSet | undefined {
      const helper = turn.source === "handoff";
      const allowed = grantedTools(bot.tools);
      const peers = opts.handoffs && allowed.includes(DELEGATE) ? opts.handoffs.helpers(owner, bot) : [];
      const delegate = peers.length > 0 ? createDelegateTool(opts.handoffs!, peers, { owner, bot, signal }) : undefined;
      const wantsScreen = opts.computer !== undefined && allowed.includes(COMPUTER_TOOL) && (!helper || HELPER_ALLOWED.computer);
      const computer = wantsScreen ? createComputerTool({ db, ...opts.computer! }, { owner, bot, signal, keyPass: !asksForEveryTool(turn.source) }) : undefined;
      const screenUnavailable =
        wantsScreen && !computer ? `${bot.name} may use a laptop's screen, but its laptop is not picked or no longer paired. Pick one in its Bot panel on the chat page.` : undefined;
      const tools = allowed.filter(
        (name): name is BuiltinTool =>
          name !== "mcp" && name !== COMPUTER_TOOL && (name !== "memory" || (turn.memory !== false && opts.memories !== undefined)) && (!helper || HELPER_ALLOWED[name]) && (name !== DELEGATE || delegate !== undefined),
      );
      const mcpTools = allowed.includes("mcp") && (!helper || HELPER_ALLOWED.mcp) ? (opts.mcp?.toolsFor?.(owner) ?? opts.mcp?.tools ?? []) : [];
      const enabled = skills ? skills.list() : [];
      if (tools.length === 0 && enabled.length === 0 && mcpTools.length === 0 && !computer && !screenUnavailable) return undefined;
      const granted = new Map(
        tools
          .filter((name) => name !== DELEGATE)
          .map((name) => {
            const impl = implementation(name, bot, owner, turn.source, signal);
            return [name as string, UNTRUSTED_TOOLS.includes(name) ? { ...impl, untrusted: true } : impl];
          }),
      );
      if (delegate && tools.includes(DELEGATE)) granted.set(DELEGATE, delegate.gated);
      const skill = enabled.length > 0 ? skillTool(enabled, skills!) : undefined;
      if (skill) granted.set(USE_SKILL, skill.gated);
      for (const t of mcpTools) granted.set(t.name, mcpTool(t, signal));
      if (computer) granted.set(COMPUTER_TOOL, computer.gated);

      async function call(name: string, args: unknown, cancel?: AbortSignal): Promise<string> {
        const tool = granted.get(name);
        if (!tool) return refused("unknown_tool", `you have no tool named ${name}`);
        const pending = tool.prepare(args);
        const prepared = pending instanceof Promise ? await pending : pending;
        if (!prepared.ok) return JSON.stringify(prepared);

        const subject = { ownerId: owner, botId: bot.id, tool: tool.ruleTool ?? name };
        const log = (outcome: Outcome): void => {
          if (outcome === "blocked" || outcome === "denied" || outcome === "timed_out") computer?.endPass();
          recordAction(db, { ...subject, action: name, detail: { summary: prepared.summary, outcome, ...prepared.logged?.() } });
        };
        const verdict = checkTool(db, {
          ...subject,
          risk: tool.risk,
          summary: prepared.summary,
          detail: prepared.approval,
          requireApproval: asksForEveryTool(turn.source) || tool.alwaysAsk === true,
          covered: prepared.covered,
        });
        if (verdict.outcome === "block") {
          log("blocked");
          return refused("blocked", "your owner does not allow this tool");
        }
        if (verdict.outcome === "pending") {
          const answer = (): string | undefined => getApproval(db, { ownerId: owner, id: verdict.approvalId })?.status;
          const wait = signal && cancel ? AbortSignal.any([signal, cancel]) : (signal ?? cancel);
          let status = answer();
          try {
            while (status === "pending") {
              await sleep(approvalPollMs, wait);
              status = answer();
            }
          } catch (err) {
            // Nobody waits for this call any more: close its card, so a late approval cannot send it.
            resolveApproval(db, { ownerId: owner, id: verdict.approvalId, decision: "denied" });
            throw err;
          }
          const decision = status === "approved" ? "approved" : "denied";
          recordApproval(db, { ...subject, action: name, decision, detail: { summary: prepared.summary, status } });
          if (status === "timed_out") {
            log("timed_out");
            return refused("timed_out", "nobody answered the approval request in time, so the call did not run");
          }
          if (decision === "denied") {
            log("denied");
            return refused("denied", "your owner denied this call");
          }
          if (listRules(db, { ownerId: owner, botId: bot.id }).get(subject.tool) === "block") {
            log("blocked"); // set while the card waited
            return refused("blocked", "your owner does not allow this tool");
          }
        }

        try {
          const result = await prepared.run(cancel);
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
          ...tools.map((name) => (name === DELEGATE ? delegate!.definition : { name, ...SPECS[name] })),
          ...(skill ? [skill.definition] : []),
          ...mcpTools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema })),
          ...(computer ? [computer.definition] : []),
        ],
        call,
        ...(computer ? { screen: computer.loop } : {}),
        ...(screenUnavailable ? { screenUnavailable } : {}),
      };
    },
  };
}

export type Toolbox = ReturnType<typeof createToolbox>;
