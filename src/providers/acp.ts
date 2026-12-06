import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { CommandNotFound, envWith } from "./process.ts";
import type { AcpLaunch as VaultAcpLaunch } from "../vault/vault.ts";
import { Unauthorized } from "./retry.ts";
import { isRecord, type Driver, type ModelInfo, type PermissionAsk, type RunResult } from "./types.ts";

/**
 * A client for the Agent Client Protocol (https://agentclientprotocol.com): JSON-RPC 2.0 over an agent's stdin and
 * stdout, one JSON message per line. Any tool that speaks it can be a provider, so this one file covers OpenCode, Grok,
 * Hermes, Gemini, Cursor, Pi, Muse, DeepSeek, Kimi, GitHub Copilot and an agent the owner adds by hand.
 *
 * Deorbital offers the agent no file or terminal capability, so the agent uses its own tools under its own safety
 * model, as the Claude and Codex drivers leave theirs to those CLIs. When the agent asks permission for a tool call,
 * the answer comes from the run's `approve` function, one call at a time. With none, or when it says no, fails or the run
 * stops, the answer is no: a run no one is watching must not approve its own actions. Only the one-time options are ever
 * chosen, so an answer never lasts beyond the call it was given for.
 */

type Launch = Pick<VaultAcpLaunch, "command" | "args">;
/** `secret` is the stored API key, when there is one: it is cut out of everything the agent says or prints before anyone else sees it. */
export type AcpOptions = { env?: NodeJS.ProcessEnv; startupMs?: number; secret?: string };

/** The model name Deorbital uses for an agent that does not let a client choose one. */
export const AGENT_DEFAULT_MODEL = "default";

const PROTOCOL_VERSION = 1;
const AUTH_REQUIRED = -32000;
const METHOD_NOT_FOUND = -32601;
const STARTUP_MS = 120_000;
const TERM_AFTER_MS = 1000;
const KILL_AFTER_MS = 5000;
/** A message from the agent longer than this ends the run: no real message is that long, and an unbroken stream of bytes would fill memory. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const STDERR_KEPT = 8192;

/** The agent answered a request with a JSON-RPC error. `code` is the protocol's number for it. */
export class AcpError extends Error {
  code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

/** The agent needs the owner to sign in with its own tool first. A run that hits this moves on to the bot's backup or the owner's fallback, as a refused key does. */
export class AcpNeedsLogin extends Unauthorized {}

type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void };

type Agent = {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params: unknown): void;
  /** Called with each `session/update` the agent sends. */
  onUpdate: (update: Record<string, unknown>) => void;
  /** Decides a tool-permission request. Until a run sets it, every request is refused. */
  onPermission: (ask: PermissionAsk) => Promise<boolean>;
  /** How many tool-permission requests were refused. */
  refused: number;
  close(): void;
};

/** What the agent printed on stderr last, which is where it says why it quit. */
const tail = (text: string): string => text.trim().slice(-500);

function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error("The operation was aborted"), { name: "AbortError", cause: signal.reason });
}

/** Start the agent and read its messages. Rejects with `CommandNotFound` when the command is not on this machine. */
function start(launch: Launch, opts: { cwd?: string; env?: NodeJS.ProcessEnv; hide: (text: string) => string }): Promise<Agent> {
  return new Promise((resolve, reject) => {
    // Its own process group, so closing the agent also ends what the agent started.
    const child: ChildProcessWithoutNullStreams = spawn(launch.command, launch.args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    const decoder = new StringDecoder("utf8");
    const signalGroup = (sig: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        child.kill(sig);
      }
    };
    const pending = new Map<number, Pending>();
    let nextId = 1;
    let stderr = "";
    let buffer = "";
    let exited: Error | undefined;
    let killer: NodeJS.Timeout | undefined;

    const agent: Agent = {
      onUpdate: () => {},
      onPermission: () => Promise.resolve(false),
      refused: 0,
      request(method, params) {
        if (exited) return Promise.reject(exited);
        const id = nextId++;
        return new Promise((res, rej) => {
          pending.set(id, { resolve: res, reject: rej });
          send({ jsonrpc: "2.0", id, method, params });
        });
      },
      notify: (method, params) => send({ jsonrpc: "2.0", method, params }),
      close() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.stdin.end();
        const term = setTimeout(() => {
          signalGroup("SIGTERM");
          killer = setTimeout(() => signalGroup("SIGKILL"), KILL_AFTER_MS);
          killer.unref();
        }, TERM_AFTER_MS);
        term.unref();
        child.once("exit", () => clearTimeout(term));
      },
    };

    function send(message: object): void {
      if (!exited && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    function fail(err: Error): void {
      exited ??= err;
      for (const p of pending.values()) p.reject(err);
      pending.clear();
    }

    /** A request from the agent. Only the permission request has an answer. */
    function answer(id: unknown, method: string, params: unknown): void {
      if (method !== "session/request_permission") {
        send({ jsonrpc: "2.0", id, error: { code: METHOD_NOT_FOUND, message: `Deorbital does not offer ${method}` } });
        return;
      }
      const options = isRecord(params) && Array.isArray(params.options) ? params.options : [];
      // Only the one-time options: an "always" answer would outlive the call the owner was asked about.
      const option = (kind: string): string | undefined => {
        const found = options.find((o) => isRecord(o) && o.kind === kind && typeof o.optionId === "string");
        return isRecord(found) ? (found.optionId as string) : undefined;
      };
      const reply = (optionId: string | undefined): void =>
        send({ jsonrpc: "2.0", id, result: { outcome: optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId } } });
      const allowed = option("allow_once");
      const refuse = (): void => {
        agent.refused++;
        reply(option("reject_once"));
      };
      if (allowed === undefined) return refuse(); // nothing the owner could approve, so nobody is asked
      let decision: Promise<boolean>;
      try {
        decision = Promise.resolve(agent.onPermission(describe(params, opts.hide)));
      } catch {
        decision = Promise.resolve(false);
      }
      decision.then((ok) => (ok === true ? reply(allowed) : refuse()), refuse);
    }

    function handle(line: string): void {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return; // some agents print a banner on stdout; only JSON objects are protocol
      }
      if (!isRecord(message)) return;
      const { id, method } = message;
      if (typeof method === "string") {
        if (id === undefined || id === null) {
          if (method === "session/update" && isRecord(message.params) && isRecord(message.params.update)) agent.onUpdate(message.params.update);
        } else answer(id, method, message.params);
        return;
      }
      if (typeof id !== "number") return;
      const waiting = pending.get(id);
      if (!waiting) return;
      pending.delete(id);
      if (isRecord(message.error)) waiting.reject(new AcpError(errorText(message.error), typeof message.error.code === "number" ? message.error.code : 0));
      else waiting.resolve(message.result);
    }

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      if (buffer.length > MAX_FRAME_BYTES) {
        buffer = "";
        fail(new Error(`${launch.command} sent a message larger than ${MAX_FRAME_BYTES / 1024 / 1024} MB`));
        signalGroup("SIGKILL");
        return;
      }
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line !== "") handle(line);
      }
    });
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString("utf8")).slice(-STDERR_KEPT)));
    const said = (): string => (stderr === "" ? "" : `: ${tail(opts.hide(stderr))}`);
    child.stdin.on("error", () => {});
    child.on("error", (err: NodeJS.ErrnoException) => {
      const failure = err.code === "ENOENT" ? new CommandNotFound(`"${launch.command}" was not found. Is it installed and on PATH?`) : err;
      fail(failure);
      reject(failure);
    });
    // `exit`, not `close`: a child the agent left behind can hold the pipes open long after the agent itself has gone.
    child.on("exit", (code) => {
      clearTimeout(killer);
      fail(new Error(`${launch.command} stopped (exit code ${code})${said()}`));
    });
    child.on("spawn", () => resolve(agent));
  });
}

const ASK_CHARS = 300;
const ASK_PATHS = 5;
/** Say what a permission request is for. The tool wrote the words, so they lose control characters and the key, and stay short. */
function describe(params: unknown, hide: (text: string) => string): PermissionAsk {
  const call = isRecord(params) && isRecord(params.toolCall) ? params.toolCall : {};
  const clean = (v: unknown): string => hide(typeof v === "string" ? v : "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, ASK_CHARS);
  const paths = Array.isArray(call.locations) ? call.locations.flatMap((l) => (isRecord(l) && clean(l.path) !== "" ? [clean(l.path)] : [])).slice(0, ASK_PATHS) : [];
  const kind = clean(call.kind);
  return { summary: clean(call.title) || "use one of its tools", ...(kind === "" ? {} : { kind }), paths };
}

/** An agent often answers "Internal error" and keeps the real reason in `data.message`, so that is the text a person needs. */
function errorText(error: Record<string, unknown>): string {
  const base = typeof error.message === "string" ? error.message : "the agent reported an error";
  const detail = isRecord(error.data) && typeof error.data.message === "string" ? error.data.message : undefined;
  return detail && !base.includes(detail) ? `${base}: ${detail}` : base;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** The models a `session/new` answer offers, and the one in use. Newer agents send a `model` config option, older ones a `models` list. */
export type ReadModels = {
  models: { id: string; name: string }[];
  current: string | null;
  via: "config" | "set_model" | null;
  configId?: string;
  /** The agent's reasoning levels, from its `thought_level` option, and the one it uses now. Empty when it has none. */
  efforts: { id: string; levels: string[]; current: string | null } | null;
};

export function readModels(session: unknown): ReadModels {
  if (!isRecord(session)) return { models: [], current: null, via: null, efforts: null };
  const options = Array.isArray(session.configOptions) ? session.configOptions : [];
  const levelOption = options.find((o) => isRecord(o) && o.type === "select" && o.category === "thought_level");
  const efforts = isRecord(levelOption) && Array.isArray(levelOption.options) && text(levelOption.id)
    ? { id: levelOption.id as string, levels: levelOption.options.flatMap((o) => (isRecord(o) && text(o.value) ? [o.value as string] : [])), current: text(levelOption.currentValue) ?? null }
    : null;
  const option = options.find((o) => isRecord(o) && o.type === "select" && (o.category === "model" || o.id === "model"));
  if (isRecord(option) && Array.isArray(option.options)) {
    const flat = option.options.flatMap((o): unknown[] => (isRecord(o) && Array.isArray(o.options) ? o.options : [o]));
    const models = flat.flatMap((o) => (isRecord(o) && text(o.value) ? [{ id: o.value as string, name: text(o.name) ?? (o.value as string) }] : []));
    return { models, current: text(option.currentValue) ?? null, via: "config", configId: text(option.id) ?? "model", efforts };
  }
  if (isRecord(session.models) && Array.isArray(session.models.availableModels)) {
    const models = session.models.availableModels.flatMap((m) => (isRecord(m) && text(m.modelId) ? [{ id: m.modelId as string, name: text(m.name) ?? (m.modelId as string) }] : []));
    return { models, current: text(session.models.currentModelId) ?? null, via: "set_model", efforts };
  }
  return { models: [], current: null, via: null, efforts };
}

/** Initialize the agent and open a session, signing in with the method the agent names first if it says it needs one. */
async function open(agent: Agent, cwd: string, hasKey: boolean): Promise<{ sessionId: string; session: unknown }> {
  const init = await agent.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: "deorbital", title: "Deorbital", version: "0" },
  });
  const methods = isRecord(init) && Array.isArray(init.authMethods) ? init.authMethods.filter((m): m is Record<string, unknown> => isRecord(m) && typeof m.id === "string") : [];
  const create = (): Promise<unknown> => agent.request("session/new", { cwd, mcpServers: [] });
  let session: unknown;
  try {
    session = await create();
  } catch (err) {
    if (!(err instanceof AcpError) || err.code !== AUTH_REQUIRED) throw err;
    const method = (hasKey ? methods.find((m) => /key/i.test(m.id as string)) : undefined) ?? methods.find((m) => m.type === undefined || m.type === "agent") ?? methods[0];
    if (!method) throw new AcpNeedsLogin("The agent needs you to sign in. Sign in with its own command on this machine, then try again.");
    try {
      await agent.request("authenticate", { methodId: method.id });
      session = await create();
    } catch (authErr) {
      if (authErr instanceof AcpError) throw new AcpNeedsLogin(`The agent needs you to sign in (${authErr.message}). Sign in with its own command on this machine, then try again.`);
      throw authErr;
    }
  }
  const sessionId = isRecord(session) ? text(session.sessionId) : undefined;
  if (!sessionId) throw new Error("the agent did not open a session");
  return { sessionId, session };
}

/** Stop waiting for `work` when `signal` aborts. The agent is closed by the caller's `finally`. */
function unlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  work.catch(() => {}); // a step abandoned because of an abort may still fail later, and no one is left to hear it
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError(signal));
    const stop = (): void => reject(abortError(signal));
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Give up on a step the agent never answers, and say which one. */
function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The agent did not ${what} within ${Math.round(ms / 1000)} seconds.`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Runs an agent that speaks the Agent Client Protocol: one process per call. `listModels` opens a session and reads the
 * models the agent offers. An agent that offers none gets one model, `default`. `run` opens a session in the bot's
 * workspace, picks the model if the agent lets a client, sends the prompt and streams the reply. With an `apiKey` the
 * agent gets it in the environment variable the provider names.
 */
export function acpDriver(launch: Launch, { env, startupMs = STARTUP_MS, secret }: AcpOptions = {}): Driver {
  const hasKey = env !== undefined;
  const hide = (text: string): string => (secret ? text.replaceAll(secret, "[key hidden]") : text);
  return {
    async listModels(signal) {
      signal?.throwIfAborted();
      const agent = await start(launch, { cwd: tmpdir(), env, hide });
      try {
        const { session } = await unlessAborted(within(startupMs, "start", open(agent, tmpdir(), hasKey)), signal);
        const { models, efforts } = readModels(session);
        // The agent names its reasoning levels for the whole session, not per model, so every model lists them.
        const levels = { efforts: efforts?.levels ?? [], defaultEffort: efforts?.current ?? null };
        if (models.length === 0) return [{ id: AGENT_DEFAULT_MODEL, name: "Agent default", contextLength: null, listed: true, ...levels }];
        return models.map((m): ModelInfo => ({ id: m.id, name: hide(m.name), contextLength: null, listed: true, ...levels }));
      } finally {
        agent.close();
      }
    },

    async run({ model, effort, prompt, cwd, signal, onText, approve }): Promise<RunResult> {
      signal?.throwIfAborted();
      // Ends every wait for the owner when the run ends, so no question the agent asked outlives the run it was asked in.
      const ended = new AbortController();
      const asking = signal ? AbortSignal.any([signal, ended.signal]) : ended.signal;
      const agent = await start(launch, { cwd, env, hide });
      let sessionId: string | undefined;
      const stop = (): void => {
        if (sessionId) agent.notify("session/cancel", { sessionId });
      };
      signal?.addEventListener("abort", stop, { once: true });
      try {
        const opened = await unlessAborted(within(startupMs, "start", open(agent, cwd ?? process.cwd(), hasKey)), signal);
        sessionId = opened.sessionId;
        const offered = readModels(opened.session);
        if (model !== AGENT_DEFAULT_MODEL && model !== offered.current) {
          if (offered.via === "config") await unlessAborted(within(startupMs, "pick the model", agent.request("session/set_config_option", { sessionId, configId: offered.configId, value: model })), signal);
          else if (offered.via === "set_model") await unlessAborted(within(startupMs, "pick the model", agent.request("session/set_model", { sessionId, modelId: model })), signal);
          else throw new Error(`This agent does not let Deorbital choose a model, so use "${AGENT_DEFAULT_MODEL}".`);
        }
        if (effort && offered.efforts?.levels.includes(effort) && effort !== offered.efforts.current) {
          await unlessAborted(within(startupMs, "set the reasoning level", agent.request("session/set_config_option", { sessionId, configId: offered.efforts.id, value: effort })), signal);
        }
        let reply = "";
        let sent = 0;
        // The end of the reply is held back while it could be the start of the key, so a key split across two chunks never goes out.
        const holdBack = secret ? secret.length - 1 : 0;
        const send = (final: boolean): void => {
          const shown = hide(reply);
          const upto = final ? shown.length : Math.max(sent, shown.length - holdBack);
          if (upto > sent) onText?.(shown.slice(sent, upto));
          sent = Math.max(sent, upto);
        };
        // Waiting on an owner is not a step to hurry: the caller's own deadline ends it, and so does an abort.
        if (approve) agent.onPermission = (ask) => unlessAborted(approve(ask, asking), asking);
        agent.onUpdate = (update) => {
          if (update.sessionUpdate !== "agent_message_chunk" || !isRecord(update.content) || update.content.type !== "text") return;
          const piece = text(update.content.text);
          if (piece === undefined) return;
          reply += piece;
          send(false);
        };
        const done = await unlessAborted(agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }), signal);
        const reason = isRecord(done) ? done.stopReason : undefined;
        if (reason === "refusal") throw new Error("The agent refused the request.");
        if (reason === "cancelled") throw new Error("The agent stopped before it answered.");
        if (reply.trim() === "") {
          const refused = agent.refused > 0 ? ` It asked permission for ${agent.refused} tool ${agent.refused === 1 ? "call" : "calls"}, which were not approved.` : "";
          throw new Error(`The agent finished without a message.${refused}`);
        }
        send(true);
        return { text: hide(reply) };
      } finally {
        ended.abort();
        signal?.removeEventListener("abort", stop);
        agent.close();
      }
    },
  };
}

/** The environment for an agent: this process's, with the stored key under the variable the provider names. */
export const acpEnv = (keyEnv: string | null, apiKey: string | undefined): NodeJS.ProcessEnv | undefined => (keyEnv === null ? undefined : envWith(keyEnv, apiKey));
