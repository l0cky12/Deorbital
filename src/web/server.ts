import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { BotId, Bots } from "../bots/bots.ts";
import { requestBytes, type AttachmentInput } from "../chat/attachments.ts";
import { ChatError, type Chat, type ConversationId, type Message } from "../chat/chat.ts";
import type { OwnerId } from "../db/owner.ts";
import type { DeviceId } from "../devices/devices.ts";
import { MAX_ABOUT_ME, type AboutMe } from "../profile/about-me.ts";
import { isRecord } from "../providers/types.ts";
import type { ScheduleId } from "../scheduler/scheduler.ts";
import type { TriggerId } from "../triggers/triggers.ts";
import type { WatchId } from "../watches/watches.ts";
import { exportToMarkdown, ImportRejected, type Transfer } from "../transfer/transfer.ts";
import type { Search } from "../search/search.ts";
import type { ProviderId } from "../vault/vault.ts";
import type { Asset } from "./assets.ts";
import type { ApprovalsApi } from "./approvals.ts";
import type { AuthApi } from "./auth.ts";
import type { DevicesApi } from "./devices.ts";
import { HttpError, json, readBody, readJson } from "./http.ts";
import type { LinkApi } from "./link.ts";
import type { MemoriesApi } from "./memories.ts";
import type { McpServersApi } from "./mcp-servers.ts";
import type { McpSignInApi } from "./mcp-sign-in.ts";
import type { ListRequest, ModelsApi } from "./models.ts";
import type { SchedulesApi } from "./schedules.ts";
import type { SettingsApi } from "./settings.ts";
import type { TriggersApi } from "./triggers.ts";
import type { UpdatesApi } from "./updates.ts";
import type { UsageApi } from "./usage.ts";
import type { WakeApi } from "./wake.ts";
import type { WatchesApi } from "./watches.ts";

export type WebDeps = {
  /** Deorbital ships single-user: every signed-in request acts as this owner. */
  owner: OwnerId;
  /** Sign-in. Every route outside PUBLIC_ROUTES needs the session it checks. */
  auth: AuthApi;
  bots: Pick<Bots, "list">;
  chat: Chat;
  search: Pick<Search, "search">;
  settings: SettingsApi;
  /** The model lists and which models show. Without it the provider model routes are not served. */
  models?: ModelsApi;
  /** The remote MCP servers an owner adds from Settings. Without it the routes are not served. */
  mcpServers?: McpServersApi;
  /** Whether a newer release than the running one exists. Without it GET /api/update is not served. */
  updates?: UpdatesApi;
  /** Signing in to remote MCP servers. Without it the sign-in routes are not served. */
  mcpSignIn?: McpSignInApi;
  schedules: SchedulesApi;
  approvals: ApprovalsApi;
  transfer?: Pick<Transfer, "export" | "import">;
  usage: UsageApi;
  memories: MemoriesApi;
  aboutMe: AboutMe;
  /** Starts a run from a signed outside call. Without it POST /api/bots/:id/wake is not served. */
  wake?: WakeApi;
  /** Pages the bots watch. Without it the /api/watches routes are not served. */
  watches?: WatchesApi;
  /** Event triggers. Without it the /api/triggers routes and a bot's trigger list are not served. */
  triggers?: TriggersApi;
  /** Paired laptops. Without it the /api/devices routes are not served. */
  devices?: DevicesApi;
  /** The signed link to those laptops, and its kill switch. Without it their routes are not served. */
  link?: LinkApi;
  /** Pages and files served as they are, by path. */
  assets: Record<string, Asset>;
  /** Host names the server answers to. Anything else is refused, which stops DNS-rebinding attacks. */
  allowedHosts: readonly string[];
};

const STATUS: Record<string, number> = { not_found: 404, busy: 409, invalid: 400, empty_reply: 502, capped: 402 };
const ID = "([0-9a-f-]{36})";
/** An import carries whole conversations, so it may be far larger than any other request. */
const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

/** The only routes served without a session. Everything else, unknown paths included, gets 401. */
const PUBLIC_ROUTES: readonly (readonly [method: string, path: RegExp])[] = [
  ["GET", /^\/login$/],
  ["GET", /^\/app\.css$/],
  ["GET", /^\/api\/auth\/status$/],
  ["POST", /^\/api\/auth\/login$/],
  ["POST", /^\/api\/auth\/setup$/],
  ["POST", new RegExp(`^/api/bots/${ID}/wake$`)], // checks its own signature
  ["POST", new RegExp(`^/api/triggers/${ID}/event$`)], // so does a trigger
  ["POST", /^\/api\/devices\/claim$/], // checks its own pairing code
  ["GET", new RegExp(`^/api/devices/${ID}/link$`)], // a laptop signs each link request with its own key
  ["POST", new RegExp(`^/api/devices/${ID}/link$`)],
];
const isPublic = (method: string | undefined, path: string): boolean => PUBLIC_ROUTES.some(([m, p]) => m === method && p.test(path));

/** What a browser gets for a page it may not see yet: a 401 that sends it on to the sign-in page. */
const SIGN_IN_REDIRECT =
  '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=/login"><title>Sign in · Deorbital</title><p><a href="/login">Sign in to Deorbital</a></p>';

const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** Files arrive as `{ name, data }` with `data` in base64. Their size and type are checked by the chat. */
function parseAttachments(value: unknown): AttachmentInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new HttpError(400, "attachments must be a list");
  return value.map((a) => {
    if (!isRecord(a) || typeof a.name !== "string" || typeof a.data !== "string") {
      throw new HttpError(400, "each attachment needs a name and base64 data");
    }
    return { name: a.name, data: Buffer.from(a.data, "base64") };
  });
}

/** An abort signal that fires if the browser goes away before the response is finished. */
function abortOnClose(res: ServerResponse): AbortSignal {
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });
  return abort.signal;
}

const listRequest = (url: URL, res: ServerResponse): ListRequest => ({ fresh: url.searchParams.get("fresh") === "1", signal: abortOnClose(res) });

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The page the owner's browser lands on after a sign-in to an MCP server: one sentence, and the way back to Settings. */
const callbackPage = (ok: boolean, message: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${ok ? "Signed in" : "Sign-in did not finish"} · Deorbital</title></head>` +
  `<body style="font: 16px/1.5 system-ui, sans-serif; margin: 32px auto; max-width: 40rem; padding: 0 16px"><h1>${ok ? "Signed in" : "Sign-in did not finish"}</h1><p>${escapeHtml(message)}</p><p><a href="/settings">Back to Settings</a></p></body></html>`;

export function createWebServer(deps: WebDeps): Server {
  const { owner, auth, bots, chat, search, settings, approvals, schedules, memories, aboutMe, usage, transfer } = deps;
  const watchesApi = (): WatchesApi => {
    if (!deps.watches) throw new HttpError(404, "not found");
    return deps.watches;
  };
  const triggersApi = (): TriggersApi => {
    if (!deps.triggers) throw new HttpError(404, "not found");
    return deps.triggers;
  };
  const devicesApi = (): DevicesApi => {
    if (!deps.devices) throw new HttpError(404, "not found");
    return deps.devices;
  };
  const modelsApi = (): ModelsApi => {
    if (!deps.models) throw new HttpError(404, "not found");
    return deps.models;
  };
  const mcpServersApi = (): McpServersApi => {
    if (!deps.mcpServers) throw new HttpError(404, "not found");
    return deps.mcpServers;
  };
  const updatesApi = (): UpdatesApi => {
    if (!deps.updates) throw new HttpError(404, "not found");
    return deps.updates;
  };
  const mcpSignInApi = (): McpSignInApi => {
    if (!deps.mcpSignIn) throw new HttpError(404, "not found");
    return deps.mcpSignIn;
  };
  const linkApi = (): LinkApi => {
    if (!deps.link) throw new HttpError(404, "not found");
    return deps.link;
  };

  /** Stream a turn's reply as server-sent events. Failures before the first byte get a real status. */
  async function streamTurn(
    res: ServerResponse,
    run: (opts: { signal: AbortSignal; onText: (text: string) => void }) => Promise<{ user: Message; assistant: Message }>,
  ): Promise<void> {
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort(); // the browser went away: stop the bot, stop the spend
    });
    let started = false;
    const emit = (event: unknown): void => {
      if (!started) {
        started = true;
        res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
        res.flushHeaders();
      }
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      const { user, assistant } = await run({ signal: abort.signal, onText: (text) => emit({ type: "text", text }) });
      if (abort.signal.aborted) return;
      emit({ type: "done", user, assistant });
      res.end();
    } catch (err) {
      if (abort.signal.aborted) return;
      if (err instanceof ChatError && err.code === "stopped") {
        emit({ type: "stopped" }); // stopped before the bot said anything: nothing to keep
        return void res.end();
      }
      const message = err instanceof Error ? err.message : "the bot failed";
      if (!started) throw err instanceof ChatError ? err : new HttpError(502, message); // what the provider said
      emit({ type: "error", message });
      res.end();
    }
  }

  async function messageBody(req: IncomingMessage, withFiles = false): Promise<{ content: string; attachments: AttachmentInput[] }> {
    const body = await readJson(req, withFiles ? requestBytes(chat.limits) : undefined);
    if (!isRecord(body) || typeof body.content !== "string") throw new HttpError(400, "content must be a string");
    return { content: body.content, attachments: withFiles ? parseAttachments(body.attachments) : [] };
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (!deps.allowedHosts.includes(host)) throw new HttpError(403, "unexpected host");
    // A page on another site can send a request from the user's browser. It cannot hide where it came from.
    // The session cookie goes to any page on the same host name, whatever its port, so a write from "same-site"
    // (another port here) is refused as well as one from another site. Only the app's own pages are "same-origin".
    const fetchSite = req.headers["sec-fetch-site"];
    if (req.method !== "GET" && req.method !== "HEAD" && (fetchSite === "same-site" || fetchSite === "cross-site")) {
      throw new HttpError(403, "unexpected origin");
    }
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers.origin !== undefined) {
      let origin = "";
      try {
        origin = new URL(req.headers.origin).hostname;
      } catch {}
      if (!deps.allowedHosts.includes(origin)) throw new HttpError(403, "unexpected origin");
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    res.setHeader("Cache-Control", "no-store"); // a shared cache must never answer for the session check
    if (!isPublic(req.method, path) && !auth.signedIn(req)) {
      if (path.startsWith("/api/")) return json(res, 401, { error: "sign in required" });
      return void res
        .writeHead(401, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff" })
        .end(SIGN_IN_REDIRECT);
    }

    const at = (method: string, pattern: string): RegExpExecArray | null =>
      req.method === method ? new RegExp(`^${pattern}$`).exec(path) : null;
    let m: RegExpExecArray | null;

    const asset = req.method === "GET" ? deps.assets[path] : undefined;
    if (asset) {
      res
        .writeHead(200, { "Content-Type": asset.type, "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff" })
        .end(asset.body);
    } else if (at("GET", "/api/auth/status")) {
      json(res, 200, auth.status(req));
    } else if (at("POST", "/api/auth/login")) {
      await auth.login(req, res);
    } else if (at("POST", "/api/auth/setup")) {
      await auth.setup(req, res);
    } else if (at("POST", "/api/auth/logout")) {
      auth.logout(req, res);
    } else if (at("POST", "/api/auth/logout-all")) {
      auth.logoutAll(req, res);
    } else if (at("GET", "/api/bots")) {
      json(res, 200, bots.list(owner).map((b) => ({ id: b.id, name: b.name, model: b.selection.model, color: b.color })));
    } else if (at("POST", "/api/bots")) {
      json(res, 201, await settings.createBot(owner, await readJson(req), abortOnClose(res)));
    } else if ((m = at("GET", `/api/bots/${ID}`))) {
      json(res, 200, settings.getBot(owner, m[1] as BotId));
    } else if ((m = at("PATCH", `/api/bots/${ID}`))) {
      json(res, 200, await settings.updateBot(owner, m[1] as BotId, await readJson(req), abortOnClose(res)));
    } else if ((m = at("DELETE", `/api/bots/${ID}`))) {
      json(res, 200, settings.removeBot(owner, m[1] as BotId));
    } else if (at("GET", "/api/search")) {
      const q = url.searchParams.get("q") ?? "";
      if (q.length > 200) throw new HttpError(400, "search for at most 200 characters");
      json(res, 200, search.search(owner, q));
    } else if (at("GET", "/api/about-me")) {
      json(res, 200, { text: aboutMe.get(owner) });
    } else if (at("PUT", "/api/about-me")) {
      const body = await readJson(req);
      if (!isRecord(body) || typeof body.text !== "string") throw new HttpError(400, "text must be a string");
      if (body.text.length > MAX_ABOUT_ME) throw new HttpError(400, `about me is at most ${MAX_ABOUT_ME} characters`);
      aboutMe.set(owner, body.text);
      json(res, 200, { text: aboutMe.get(owner) });
    } else if (at("GET", "/api/attachment-limits")) {
      json(res, 200, chat.limits);
    } else if (at("GET", "/api/tools")) {
      json(res, 200, settings.tools());
    } else if (at("GET", "/api/skills")) {
      json(res, 200, settings.skills());
    } else if (at("GET", "/api/providers")) {
      json(res, 200, settings.listProviders(owner));
    } else if (at("POST", "/api/providers")) {
      json(res, 201, await settings.addProvider(owner, await readJson(req), abortOnClose(res)));
    } else if ((m = at("PUT", `/api/providers/${ID}`))) {
      json(res, 200, settings.setProviderEnabled(owner, m[1] as ProviderId, await readJson(req)));
    } else if (at("PUT", "/api/settings/default-provider")) {
      json(res, 200, settings.setDefaultProvider(owner, await readJson(req)));
    } else if (at("GET", "/api/update")) {
      json(res, 200, await updatesApi().status());
    } else if (at("GET", "/api/mcp-servers")) {
      json(res, 200, mcpServersApi().list(owner));
    } else if (at("POST", "/api/mcp-servers")) {
      json(res, 201, await mcpServersApi().add(owner, await readJson(req)));
    } else if ((m = at("POST", `/api/mcp-servers/${ID}/disconnect`))) {
      json(res, 200, await mcpServersApi().disconnect(owner, m[1]!));
    } else if ((m = at("DELETE", `/api/mcp-servers/${ID}`))) {
      await mcpServersApi().remove(owner, m[1]!);
      json(res, 200, { removed: m[1] });
    } else if (at("POST", "/api/mcp/sign-in")) {
      json(res, 200, await mcpSignInApi().start(owner, auth.sessionKey(req)!, req.headers.host, await readJson(req)));
    } else if (at("GET", "/api/mcp/sign-in/callback")) {
      const done = await mcpSignInApi().callback(owner, auth.sessionKey(req)!, url.searchParams);
      res
        .writeHead(done.ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff" })
        .end(callbackPage(done.ok, done.message));
    } else if ((m = at("DELETE", `/api/providers/${ID}`))) {
      settings.removeProvider(owner, m[1] as ProviderId);
      json(res, 200, { removed: m[1] });
    } else if ((m = at("GET", `/api/providers/${ID}/models`))) {
      json(res, 200, await modelsApi().models(owner, m[1] as ProviderId, listRequest(url, res)));
    } else if ((m = at("GET", `/api/providers/${ID}/catalog`))) {
      json(res, 200, await modelsApi().catalog(owner, m[1] as ProviderId, listRequest(url, res)));
    } else if ((m = at("PUT", `/api/providers/${ID}/visibility`))) {
      json(res, 200, modelsApi().setVisibility(owner, m[1] as ProviderId, await readJson(req)));
    } else if ((m = at("DELETE", `/api/providers/${ID}/visibility`))) {
      json(res, 200, modelsApi().resetVisibility(owner, m[1] as ProviderId));
    } else if (at("GET", "/api/fallback")) {
      json(res, 200, settings.getFallback(owner));
    } else if (at("PUT", "/api/fallback")) {
      json(res, 200, await settings.setFallback(owner, await readJson(req), abortOnClose(res)));
    } else if (at("DELETE", "/api/fallback")) {
      json(res, 200, settings.clearFallback(owner));
    } else if (at("GET", "/api/schedules")) {
      json(res, 200, schedules.listAll(owner));
    } else if ((m = at("GET", `/api/bots/${ID}/schedules`))) {
      json(res, 200, schedules.list(owner, m[1] as BotId));
    } else if ((m = at("POST", `/api/bots/${ID}/schedules`))) {
      json(res, 201, schedules.create(owner, m[1] as BotId, await readJson(req)));
    } else if ((m = at("PATCH", `/api/schedules/${ID}`))) {
      json(res, 200, schedules.setEnabled(owner, m[1] as ScheduleId, await readJson(req)));
    } else if ((m = at("POST", `/api/schedules/${ID}/run`))) {
      const run = schedules.runNow(owner, m[1] as ScheduleId);
      json(res, run.added ? 202 : 200, run);
    } else if ((m = at("DELETE", `/api/schedules/${ID}`))) {
      json(res, 200, schedules.remove(owner, m[1] as ScheduleId));
    } else if ((m = at("GET", `/api/bots/${ID}/watches`))) {
      json(res, 200, watchesApi().list(owner, m[1] as BotId));
    } else if ((m = at("POST", `/api/bots/${ID}/watches`))) {
      json(res, 201, await watchesApi().create(owner, m[1] as BotId, await readJson(req)));
    } else if ((m = at("PATCH", `/api/watches/${ID}`))) {
      json(res, 200, watchesApi().setEnabled(owner, m[1] as WatchId, await readJson(req)));
    } else if ((m = at("DELETE", `/api/watches/${ID}`))) {
      json(res, 200, watchesApi().remove(owner, m[1] as WatchId));
    } else if ((m = at("GET", `/api/bots/${ID}/triggers`))) {
      json(res, 200, triggersApi().list(owner, m[1] as BotId));
    } else if ((m = at("POST", `/api/bots/${ID}/triggers`))) {
      json(res, 201, triggersApi().create(owner, m[1] as BotId, await readJson(req)));
    } else if ((m = at("PATCH", `/api/triggers/${ID}`))) {
      json(res, 200, triggersApi().setEnabled(owner, m[1] as TriggerId, await readJson(req)));
    } else if ((m = at("DELETE", `/api/triggers/${ID}`))) {
      json(res, 200, triggersApi().remove(owner, m[1] as TriggerId));
    } else if ((m = at("POST", `/api/triggers/${ID}/event`))) {
      const result = triggersApi().event(m[1] as TriggerId, { headers: req.headers, path, body: await readBody(req) });
      if (result === "run") json(res, 202, { result });
      else res.writeHead(204, { "X-Content-Type-Options": "nosniff" }).end(); // nothing started, and nothing to say
    } else if (at("GET", "/api/devices")) {
      json(res, 200, devicesApi().list(owner));
    } else if (at("POST", "/api/devices/pairing-code")) {
      json(res, 201, devicesApi().startPairing(owner));
    } else if (at("POST", "/api/devices/claim")) {
      await devicesApi().claim(req, res);
    } else if ((m = at("PATCH", `/api/devices/${ID}`))) {
      json(res, 200, devicesApi().rename(owner, m[1] as DeviceId, await readJson(req)));
    } else if ((m = at("POST", `/api/devices/${ID}/revoke`))) {
      json(res, 200, devicesApi().revoke(owner, m[1] as DeviceId));
    } else if (at("GET", "/api/computer-secrets")) {
      json(res, 200, devicesApi().secrets(owner));
    } else if (at("POST", "/api/computer-secrets")) {
      json(res, 200, devicesApi().setSecret(owner, await readJson(req)));
    } else if ((m = at("DELETE", "/api/computer-secrets/([^/]+)"))) {
      let name: string;
      try {
        name = decodeURIComponent(m[1]!);
      } catch {
        throw new HttpError(404, "no such secret");
      }
      json(res, 200, devicesApi().removeSecret(owner, name));
    } else if (at("POST", "/api/devices/stop")) {
      json(res, 200, linkApi().stop(owner));
    } else if ((m = at("POST", `/api/devices/${ID}/ping`))) {
      json(res, 200, await linkApi().ping(owner, m[1] as DeviceId));
    } else if ((m = at("GET", `/api/devices/${ID}/link`))) {
      linkApi().open(m[1] as DeviceId, req, res);
    } else if ((m = at("POST", `/api/devices/${ID}/link`))) {
      json(res, 200, await linkApi().result(m[1] as DeviceId, req));
    } else if ((m = at("GET", `/api/bots/${ID}/approvals`))) {
      json(res, 200, approvals.pending(owner, m[1] as BotId));
    } else if ((m = at("POST", "/api/approvals/([0-9]+)"))) {
      json(res, 200, approvals.answer(owner, Number(m[1]), await readJson(req)));
    } else if ((m = at("GET", `/api/bots/${ID}/questions`))) {
      json(res, 200, approvals.questions(owner, m[1] as BotId));
    } else if ((m = at("POST", "/api/questions/([0-9]+)"))) {
      json(res, 200, approvals.answerQuestion(owner, Number(m[1]), await readJson(req)));
    } else if (at("GET", "/api/notifications")) {
      json(res, 200, approvals.notifications(owner));
    } else if ((m = at("GET", `/api/bots/${ID}/activity`))) {
      json(res, 200, approvals.activity(owner, m[1] as BotId, url.searchParams));
    } else if ((m = at("GET", "/api/screenshots/([0-9]+)"))) {
      const shot = approvals.screenshot(owner, Number(m[1]));
      res.writeHead(200, { "Content-Type": shot.mime, "Content-Length": shot.data.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).end(shot.data);
    } else if ((m = at("GET", `/api/bots/${ID}/rules`))) {
      json(res, 200, approvals.rules(owner, m[1] as BotId));
    } else if ((m = at("PUT", `/api/bots/${ID}/rules/([a-z_]+)`))) {
      json(res, 200, approvals.setRule(owner, m[1] as BotId, m[2]!, await readJson(req)));
    } else if ((m = at("DELETE", `/api/bots/${ID}/rules/([a-z_]+)`))) {
      json(res, 200, approvals.clearRule(owner, m[1] as BotId, m[2]!));
    } else if ((m = at("POST", `/api/bots/${ID}/wake`))) {
      if (!deps.wake) throw new HttpError(404, "not found");
      json(res, 202, deps.wake.wake(owner, m[1] as BotId, { headers: req.headers, path, body: await readBody(req) }));
    } else if (at("GET", "/api/usage")) {
      json(res, 200, usage.list(owner));
    } else if ((m = at("PUT", `/api/bots/${ID}/cap`))) {
      json(res, 200, usage.setCap(owner, m[1] as BotId, await readJson(req)));
    } else if ((m = at("GET", `/api/bots/${ID}/memories`))) {
      json(res, 200, memories.list(owner, m[1] as BotId));
    } else if ((m = at("PATCH", "/api/memories/([0-9]+)"))) {
      json(res, 200, memories.update(owner, Number(m[1]), await readJson(req)));
    } else if ((m = at("DELETE", "/api/memories/([0-9]+)"))) {
      json(res, 200, memories.remove(owner, Number(m[1])));
    } else if ((m = at("GET", `/api/bots/${ID}/conversations`))) {
      const archived = new URL(req.url ?? "/", "http://localhost").searchParams.get("archived") === "1";
      json(res, 200, chat.list(owner, m[1] as BotId, { archived }));
    } else if ((m = at("POST", `/api/bots/${ID}/conversations`))) {
      json(res, 201, chat.start(owner, m[1] as BotId));
    } else if ((m = at("PATCH", `/api/conversations/${ID}`))) {
      const body = await readJson(req);
      if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
      const { title, archived, memory } = body;
      if (title !== undefined && title !== null && typeof title !== "string") throw new HttpError(400, "title must be text or null");
      if (archived !== undefined && typeof archived !== "boolean") throw new HttpError(400, "archived must be true or false");
      if (memory !== undefined && typeof memory !== "boolean") throw new HttpError(400, "memory must be true or false");
      const id = m[1] as ConversationId;
      chat.update(owner, id, { title, archived });
      if (memory !== undefined) chat.setMemory(owner, id, memory);
      json(res, 200, memory === undefined ? { id } : { id, memory });
    } else if ((m = at("DELETE", `/api/conversations/${ID}`))) {
      chat.remove(owner, m[1] as ConversationId);
      json(res, 200, { removed: m[1] });
    } else if ((m = at("GET", `/api/conversations/${ID}/messages`))) {
      json(res, 200, chat.messages(owner, m[1] as ConversationId));
    } else if ((m = at("POST", `/api/conversations/${ID}/messages`))) {
      const id = m[1] as ConversationId;
      const { content, attachments } = await messageBody(req, true);
      await streamTurn(res, (opts) => chat.send(owner, id, content, { ...opts, attachments }));
    } else if ((m = at("POST", `/api/conversations/${ID}/regenerate`))) {
      const id = m[1] as ConversationId;
      await streamTurn(res, (opts) => chat.regenerate(owner, id, opts));
    } else if ((m = at("POST", `/api/conversations/${ID}/messages/([0-9]+)/edit`))) {
      const [id, messageId] = [m[1] as ConversationId, Number(m[2])];
      const { content } = await messageBody(req);
      await streamTurn(res, (opts) => chat.edit(owner, id, messageId, content, opts));
    } else if ((m = at("POST", `/api/conversations/${ID}/stop`))) {
      json(res, 200, { stopped: chat.stop(owner, m[1] as ConversationId) });
    } else if (transfer && at("GET", "/api/export")) {
      const data = transfer.export(owner);
      const markdown = new URL(req.url ?? "/", "http://localhost").searchParams.get("format") === "markdown";
      res
        .writeHead(200, {
          "Content-Type": markdown ? "text/markdown; charset=utf-8" : "application/json",
          "Content-Disposition": `attachment; filename="deorbital-export-${data.exportedAt.slice(0, 10)}.${markdown ? "md" : "json"}"`,
          "X-Content-Type-Options": "nosniff",
        })
        .end(markdown ? exportToMarkdown(data) : JSON.stringify(data, null, 2));
    } else if (transfer && at("POST", "/api/import")) {
      json(res, 200, transfer.import(owner, await readJson(req, MAX_IMPORT_BYTES)));
    } else {
      throw new HttpError(404, "not found");
    }
  }

  return createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (res.headersSent) return void res.end();
      if (err instanceof HttpError) return json(res, err.status, { ...err.extra, error: err.message });
      if (err instanceof ImportRejected) return json(res, 400, { error: err.message });
      if (err instanceof ChatError) return json(res, STATUS[err.code] ?? 500, { error: err.message });
      console.error(`${req.method} ${req.url}:`, err); // a bug, not the user's mistake: keep the detail here
      json(res, 500, { error: "something went wrong on the server" });
    });
  });
}
