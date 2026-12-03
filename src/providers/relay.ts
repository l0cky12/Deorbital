import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { COMPUTER_TOOL } from "../devices/link.ts";
import { signaturesMatch } from "../devices/link-signature.ts";
import { SCREENSHOT_NOTE } from "./openrouter.ts";
import { isRecord, ScreenUnavailable, type ScreenLoop, type ToolSet } from "./types.ts";

/** The MCP server name both CLIs see, so the computer tool reaches the model as `mcp__deorbital__computer`. */
export const RELAY_SERVER = "deorbital";
export const RELAY_TOOL = `mcp__${RELAY_SERVER}__${COMPUTER_TOOL}`;
/** Claude Code asks this tool before it runs any tool that is not already allowed (`--permission-prompt-tool`). */
export const PERMISSION_TOOL = "permission";

const MAX_BODY_BYTES = 1024 * 1024;

export type ScreenTools = ToolSet & { screen: ScreenLoop };

/**
 * The tool set, when it holds the computer tool. Throws when the bot may use a laptop's screen but cannot now, so the CLI
 * is not started with its own tools in place of the locked-down screen route.
 */
export function screenTools(tools: ToolSet | undefined): ScreenTools | undefined {
  if (tools?.screenUnavailable) throw new ScreenUnavailable(tools.screenUnavailable);
  return tools?.screen ? { ...tools, screen: tools.screen } : undefined;
}

export type Relay = {
  url: string;
  /** Sent as `Authorization: Bearer <token>`. Any other local program gets 401. */
  token: string;
  /** Calls the relay passed on to the computer tool that have finished. */
  readonly steps: number;
  /** Stop listening, and wait for the call in progress to settle. */
  close(): Promise<void>;
};

type RpcId = string | number;
type RpcRequest = { id?: RpcId | null; method: string; params?: unknown };
type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

const text = (t: string): Content => ({ type: "text", text: t });

/**
 * A per-run MCP server on loopback, spoken to over MCP's streamable HTTP (one JSON reply per POST). It does no action
 * itself: each call goes to `tools.call`, the same path the OpenRouter loop uses, so the approval card, the allowed
 * apps, the limits and the activity record all apply. The approval wait happens here, inside Deorbital, so no setting
 * of the CLI can skip it.
 *
 * One call at a time: a call that arrives while another is still running is refused, because it was aimed at a screen
 * the model has not seen yet. `stop` is called with the reason when a limit ends the run; the call is refused too, and
 * so is every call after `signal` aborts.
 */
export async function startRelay(tools: ScreenTools, opts: { permissionTool: boolean; signal: AbortSignal; stop(reason: string): void }): Promise<Relay> {
  const computer = tools.definitions.find((d) => d.name === COMPUTER_TOOL);
  if (!computer) throw new Error("the relay needs the computer tool");
  const token = randomBytes(32).toString("base64url");
  let steps = 0;
  /** The call in progress, if any. Closing the relay waits for it, so `steps` counts it. */
  let running: Promise<unknown> | undefined;
  /** Requests still waiting for their answer, by id, so a cancel notice can end one. */
  const open = new Map<RpcId, AbortController>();

  const definitions = [
    { name: computer.name, description: computer.description, inputSchema: computer.parameters },
    ...(opts.permissionTool
      ? [
          {
            name: PERMISSION_TOOL,
            description: "Deorbital answers the command-line tool's permission prompts. Only the computer tool is allowed; the owner then approves each action.",
            inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" } }, required: ["tool_name"] },
          },
        ]
      : []),
  ];

  /** Claude Code's permission prompt: allow only this relay's computer tool. The owner's approval still comes after. */
  function permission(args: Record<string, unknown>): Content[] {
    const allowed = args.tool_name === RELAY_TOOL;
    return [
      text(
        JSON.stringify(
          allowed
            ? { behavior: "allow", updatedInput: isRecord(args.input) ? args.input : {} }
            : { behavior: "deny", message: `Deorbital allows only ${RELAY_TOOL} on this run.` },
        ),
      ),
    ];
  }

  function useComputer(args: unknown, gone: AbortSignal): Promise<{ content: Content[]; isError?: boolean }> {
    if (opts.signal.aborted) return Promise.resolve({ content: [text("this run has ended")], isError: true });
    if (running) return Promise.resolve({ content: [text("one action at a time: wait for the last result, look at its screenshot, then call again")], isError: true });
    const limit = tools.screen.stopReason({ rounds: steps, spent: undefined, last: undefined });
    if (limit !== undefined) {
      opts.stop(limit);
      return Promise.resolve({ content: [text(limit)], isError: true });
    }
    const call = pass(args, AbortSignal.any([opts.signal, gone])).finally(() => {
      steps += 1; // once done, as a round counts on OpenRouter, so the last allowed step is not cut off while it waits
      running = undefined;
    });
    running = call;
    return call;
  }

  async function pass(args: unknown, cancel: AbortSignal): Promise<{ content: Content[]; isError?: boolean }> {
    try {
      const result = await tools.call(COMPUTER_TOOL, args, cancel);
      const shot = tools.screen.takeScreenshot();
      return { content: [text(result), ...(shot ? [text(SCREENSHOT_NOTE), { type: "image" as const, data: shot.data, mimeType: shot.mime }] : [])] };
    } catch (err) {
      if (cancel.aborted) return { content: [text("this call was cancelled before it ran")], isError: true };
      throw err;
    }
  }

  async function answer(req: RpcRequest, gone: AbortSignal): Promise<unknown> {
    switch (req.method) {
      case "initialize": {
        const asked = isRecord(req.params) && typeof req.params.protocolVersion === "string" ? req.params.protocolVersion : "2025-06-18";
        return { protocolVersion: asked, capabilities: { tools: {} }, serverInfo: { name: RELAY_SERVER, version: "1" } };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: definitions };
      case "tools/call": {
        const params = isRecord(req.params) ? req.params : {};
        const args = isRecord(params.arguments) ? params.arguments : {};
        if (params.name === COMPUTER_TOOL) return useComputer(args, gone);
        if (params.name === PERMISSION_TOOL && opts.permissionTool) return { content: permission(args) };
        return { content: [text(`no tool named ${String(params.name)}`)], isError: true };
      }
      default:
        throw Object.assign(new Error(`method not found: ${req.method}`), { rpcCode: -32601 });
    }
  }

  async function reply(req: RpcRequest, gone: AbortSignal): Promise<unknown> {
    try {
      return { jsonrpc: "2.0", id: req.id, result: await answer(req, gone) };
    } catch (err) {
      const code = isRecord(err) && typeof err.rpcCode === "number" ? err.rpcCode : -32603;
      if (code === -32603) console.error("screen relay call failed:", err);
      return { jsonrpc: "2.0", id: req.id, error: { code, message: code === -32603 ? "internal error" : (err as Error).message } };
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!signaturesMatch(req.headers.authorization ?? "", `Bearer ${token}`)) return void res.writeHead(401).end();
    if (req.url !== "/mcp") return void res.writeHead(404).end();
    if (req.method !== "POST") return void res.writeHead(405, { Allow: "POST" }).end(); // no server-sent stream: every answer goes in its POST's reply
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) return void res.writeHead(413).end();
      chunks.push(chunk as Buffer);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return void res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
    }
    if (!isRecord(body) || typeof body.method !== "string") return void res.writeHead(400).end();
    if (body.id === undefined || body.id === null) {
      if (body.method === "notifications/cancelled" && isRecord(body.params)) open.get(body.params.requestId as RpcId)?.abort();
      return void res.writeHead(202).end(); // a notification
    }
    // The CLI gave up on this request, by notice or by closing its connection: a call waiting for approval then ends.
    const id = body.id as RpcId;
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    open.set(id, gone);
    try {
      const answered = JSON.stringify(await reply(body as RpcRequest, gone.signal));
      if (!res.destroyed) res.writeHead(200, { "Content-Type": "application/json" }).end(answered);
    } finally {
      open.delete(id);
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      console.error("screen relay request failed:", err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    get steps() {
      return steps;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await running?.catch(() => {});
    },
  };
}
