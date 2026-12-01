import type { DatabaseSync } from "node:sqlite";
import { checkTool, getApproval, type Risk } from "../approvals/approvals.ts";
import { recordAction, recordApproval } from "../activity/log.ts";
import type { Bot } from "../bots/bots.ts";
import type { ToolName } from "../bots/tools.ts";
import type { OwnerId } from "../db/owner.ts";
import type { ToolDefinition, ToolSet } from "../providers/types.ts";
import { createAskUser } from "./ask-user.ts";
import { createHttpTool, type HttpOptions } from "./http.ts";
import type { Memories } from "../memory/memory.ts";
import { createMemoryTool, MEMORY_SPEC } from "./memory.ts";
import { sleep } from "./sleep.ts";
import { createWebTools, type WebOptions } from "./web.ts";
import { createWorkspaceFiles } from "./workspace-files.ts";

export type ToolboxOptions = {
  web?: WebOptions;
  http?: HttpOptions;
  /** Where the `memory` tool keeps its entries. Without it a bot cannot be given that tool. */
  memories?: Memories;
  /** How often a call waiting for a person's answer rechecks it. */
  approvalPollMs?: number;
  /** How long an `ask_user` question waits for an answer. Default: the same as an approval request. */
  questionTtlMs?: number;
};

/** What every tool module offers: a risk, and a `prepare` that checks input and never acts. */
type Gated = {
  risk: Risk;
  prepare(raw: unknown): { ok: false } | { ok: true; summary: string; run(): unknown };
};

/** What the model is told about each tool. A table keyed by every ToolName, so a new tool cannot skip it. */
const SPECS: Record<ToolName, Omit<ToolDefinition, "name">> = {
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
};

const refused = (reason: string, message: string): string => JSON.stringify({ ok: false, reason, message });

/**
 * Turns a bot's granted tools into the `ToolSet` a provider offers its model. Every call goes through the
 * approval layer before it runs: an `allow` rule runs it, a `block` rule or a denied or unanswered request
 * refuses it, and a request that needs a person holds the call until they answer or it times out.
 */
export function createToolbox(db: DatabaseSync, opts: ToolboxOptions = {}) {
  const { approvalPollMs = 500 } = opts;
  const web = createWebTools(opts.web);
  const http = createHttpTool(opts.http);

  function implementation(name: ToolName, bot: Pick<Bot, "id" | "workspacePath">, owner: OwnerId, signal?: AbortSignal): Gated {
    switch (name) {
      case "web_search":
        return web.search;
      case "web_browse":
        return web.browse;
      case "http_request":
        return http;
      case "workspace_files":
        return createWorkspaceFiles({ workspace: bot.workspacePath });
      case "ask_user":
        return createAskUser(db, { ownerId: owner, botId: bot.id, ttlMs: opts.questionTtlMs, pollMs: approvalPollMs, signal });
      case "memory": {
        if (!opts.memories) throw new Error("the memory tool needs ToolboxOptions.memories");
        return createMemoryTool(opts.memories, owner, bot.id);
      }
      default: {
        const unhandled: never = name;
        throw new Error(`no implementation for tool ${unhandled}`);
      }
    }
  }

  return {
    /**
     * The bot's tools for one turn, or undefined if it has none. `signal` ends any wait for an answer.
     * `memory: false` leaves the memory tool out, for a chat the owner turned memory off in.
     */
    forBot(
      owner: OwnerId,
      bot: Pick<Bot, "id" | "tools" | "workspacePath">,
      signal?: AbortSignal,
      turn: { memory?: boolean } = {},
    ): ToolSet | undefined {
      const tools = bot.tools.filter((name) => name !== "memory" || turn.memory !== false);
      if (tools.length === 0) return undefined;
      const granted = new Map(tools.map((name) => [name as string, implementation(name, bot, owner, signal)]));

      async function call(name: string, args: unknown): Promise<string> {
        const tool = granted.get(name);
        if (!tool) return refused("unknown_tool", `you have no tool named ${name}`);
        const prepared = tool.prepare(args);
        if (!prepared.ok) return JSON.stringify(prepared);

        const subject = { ownerId: owner, botId: bot.id, tool: name };
        const log = (outcome: string): void => void recordAction(db, { ...subject, action: name, detail: { summary: prepared.summary, outcome } });
        const verdict = checkTool(db, { ...subject, risk: tool.risk, summary: prepared.summary });
        if (verdict.outcome === "block") {
          log("blocked");
          return refused("blocked", "your owner does not allow this tool");
        }
        if (verdict.outcome === "pending") {
          const answer = (): string | undefined => getApproval(db, { ownerId: owner, id: verdict.approvalId })?.status;
          let status = answer();
          while (status === "pending") {
            await sleep(approvalPollMs, signal);
            status = answer();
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
        }

        try {
          const result = await prepared.run();
          log("ran");
          return JSON.stringify(result);
        } catch (err) {
          console.error(`tool ${name} failed:`, err); // a bug in a tool: keep the detail here, not in the prompt
          log("failed");
          return refused("tool_error", "the tool failed unexpectedly");
        }
      }

      return {
        definitions: tools.map((name) => ({ name, ...SPECS[name] })),
        call,
      };
    },
  };
}

export type Toolbox = ReturnType<typeof createToolbox>;
