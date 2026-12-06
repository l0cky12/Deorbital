import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { BotId, Bots } from "../bots/bots.ts";
import { ChatError, type Chat, type ConversationId, type Message } from "../chat/chat.ts";
import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import type { ScheduleId } from "../scheduler/scheduler.ts";
import type { TriggerId } from "../triggers/triggers.ts";
import type { WatchId } from "../watches/watches.ts";
import { exportToMarkdown, ImportRejected, type Transfer } from "../transfer/transfer.ts";
import type { Search } from "../search/search.ts";
import type { ProviderId } from "../vault/vault.ts";
import type { Asset } from "./assets.ts";
import type { ApprovalsApi } from "./approvals.ts";
import type { ImproveApi } from "./improve.ts";
import type { AuthApi } from "./auth.ts";
import { MAX_PICTURE_BYTES } from "../bots/picture.ts";
import { MAX_WAV_BYTES } from "../speech/transcribe.ts";
import { HttpError, json, readBody, readJson } from "./http.ts";
import type { MemoriesApi } from "./memories.ts";
import type { McpServersApi } from "./mcp-servers.ts";
import type { McpSignInApi } from "./mcp-sign-in.ts";
import type { ListRequest, ModelsApi } from "./models.ts";
import type { PictureAiApi } from "./picture-ai.ts";
import type { SchedulesApi } from "./schedules.ts";
import type { SpeechApi } from "./speech.ts";
import type { Skills } from "../skills/skills.ts";
import { toPictureView, type SettingsApi } from "./settings.ts";
import type { About } from "./about.ts";
import type { TriggersApi } from "./triggers.ts";
import type { UpdatesApi } from "./updates.ts";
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
  /** Making a bot's picture with the owner's OpenRouter key. Without it the /api/picture-generator routes are not served. */
  pictureAi?: PictureAiApi;
  /** The remote MCP servers an owner adds from Settings. Without it the routes are not served. */
  mcpServers?: McpServersApi;
  /** Whether a newer release than the running one exists, and installing it. Without it /api/update is not served. */
  updates?: UpdatesApi;
  /** What Settings > About shows: the version, the project link and the uninstall command. Without it /api/about is not served. */
  about?: () => About;
  /** Settings > Transcription: the speech models on this machine and the one the mic uses. Without it /api/speech is not served. */
  speech?: SpeechApi;
  /** Signing in to remote MCP servers. Without it the sign-in routes are not served. */
  mcpSignIn?: McpSignInApi;
  schedules: SchedulesApi;
  /** The shared skills folder, listed read-only for the Marketplace. Without it GET /api/skills is not served. */
  skills?: Pick<Skills, "list">;
  approvals: ApprovalsApi;
  transfer?: Pick<Transfer, "export" | "import">;
  memories: MemoriesApi;
  /** "Review my work": proposals for a bot's instructions that its owner accepts or rejects. Without it the /api/bots/:id/review and /api/proposals routes are not served. */
  improve?: ImproveApi;
  /** Starts a run from a signed outside call. Without it POST /api/bots/:id/wake is not served. */
  wake?: WakeApi;
  /** Pages the bots watch. Without it the /api/watches routes are not served. */
  watches?: WatchesApi;
  /** Event triggers. Without it the /api/triggers routes and a bot's trigger list are not served. */
  triggers?: TriggersApi;
  /** Pages and files served as they are, by path. */
  assets: Record<string, Asset>;
  /** Host names the server answers to. Anything else is refused, which stops DNS-rebinding attacks. */
  allowedHosts: readonly string[];
};

const STATUS: Record<string, number> = { not_found: 404, busy: 409, invalid: 400, too_large: 413, empty_reply: 502 };
const ID = "([0-9a-f-]{36})";
const SPEECH_MODEL = "([a-z0-9-]{1,40})";
const UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;
/** An import carries whole conversations, so it may be far larger than any other request. */
const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

/** The only routes served without a session. Everything else, unknown paths included, gets 401. */
const PUBLIC_ROUTES: readonly (readonly [method: string, path: RegExp])[] = [
  ["GET", /^\/login$/],
  ["GET", /^\/app\.css$/],
  ["GET", /^\/fonts\/inter-latin(-ext)?\.woff2$/],
  ["GET", /^\/api\/auth\/status$/],
  ["POST", /^\/api\/auth\/login$/],
  ["POST", /^\/api\/auth\/setup$/],
  ["POST", new RegExp(`^/api/bots/${ID}/wake$`)], // checks its own signature
  ["POST", new RegExp(`^/api/triggers/${ID}/event$`)], // so does a trigger
];
const isPublic = (method: string | undefined, path: string): boolean => PUBLIC_ROUTES.some(([m, p]) => m === method && p.test(path));

/** The writes that make, pause, resume or delete a routine (a schedule, a watch or a trigger). Run now and a trigger's signed event are not among them. */
const ROUTINE_WRITE = new RegExp(`^/api/(bots/${ID}/(schedules|watches|triggers)|(schedules|watches|triggers)/${ID})$`);
const isRoutineWrite = (method: string | undefined, path: string): boolean => method !== "GET" && method !== "HEAD" && ROUTINE_WRITE.test(path);

/** What a browser gets for a page it may not see yet: a 401 that sends it on to the sign-in page. */
const SIGN_IN_REDIRECT =
  '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=/login"><title>Sign in · Deorbital</title><p><a href="/login">Sign in to Deorbital</a></p>';

const CSP_RULES = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "font-src 'self'",
  "img-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
];
const CSP = [...CSP_RULES, "frame-ancestors 'none'"].join("; ");

/** The paths `POST .../attachments` answered with. The chat checks that each one is waiting for this conversation. */
function parseAttachments(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((a) => typeof a === "string")) throw new HttpError(400, "attachments must be a list of file paths");
  return value;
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

export function createWebServer(deps: WebDeps): Server {
  const { owner, auth, bots, chat, search, settings, approvals, schedules, memories, transfer } = deps;
  const watchesApi = (): WatchesApi => {
    if (!deps.watches) throw new HttpError(404, "not found");
    return deps.watches;
  };
  const improveApi = (): ImproveApi => {
    if (!deps.improve) throw new HttpError(404, "not found");
    return deps.improve;
  };
  const triggersApi = (): TriggersApi => {
    if (!deps.triggers) throw new HttpError(404, "not found");
    return deps.triggers;
  };
  const pictureAi = (): PictureAiApi => {
    if (!deps.pictureAi) throw new HttpError(404, "not found");
    return deps.pictureAi;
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
  const speechApi = (): SpeechApi => {
    if (!deps.speech) throw new HttpError(404, "not found");
    return deps.speech;
  };
  const mcpSignInApi = (): McpSignInApi => {
    if (!deps.mcpSignIn) throw new HttpError(404, "not found");
    return deps.mcpSignIn;
  };

  type TurnRun = (opts: { onText?: (text: string) => void; onStart?: (user: Message) => void }) => Promise<{ user: Message; assistant: Message }>;

  /**
   * Answer a turn. With `?stream=0` the answer is the stored user message, sent as soon as the reply starts; the reply's text
   * reaches the page over `/api/events`. Otherwise the reply streams in this response as server-sent events, and failures
   * before the first byte get a real status. Either way the reply runs to its end on the server: leaving does not stop it, Stop does.
   */
  async function answerTurn(url: URL, res: ServerResponse, run: TurnRun): Promise<void> {
    if (url.searchParams.get("stream") === "0") {
      let user: Message | undefined;
      const reply = run({ onStart: (u) => (user = u) });
      reply.catch(() => {}); // how it ends goes to /api/events
      if (!user) await reply; // it failed before it started: a real status for the page
      return json(res, 202, { user, turn: user!.id });
    }
    let gone = false;
    res.on("close", () => (gone = !res.writableFinished));
    let started = false;
    const emit = (event: unknown): void => {
      if (gone) return;
      if (!started) {
        started = true;
        res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
        res.flushHeaders();
      }
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      const { user, assistant } = await run({ onText: (text) => emit({ type: "text", text }) });
      if (gone) return;
      emit({ type: "done", user, assistant });
      res.end();
    } catch (err) {
      if (gone) return;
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

  /**
   * One stream per page with every reply this owner's bots are writing. It opens with the replies running now and their text
   * so far, so a page that loads, or reconnects after a drop, has the whole picture. A comment every 20 seconds keeps idle proxies from closing it.
   */
  function replyEvents(res: ServerResponse): void {
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
    const send = (event: unknown): void => void res.write(`data: ${JSON.stringify(event)}\n\n`);
    send({ type: "replies", replies: chat.replies(owner) });
    const off = chat.subscribe(owner, send);
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    res.on("close", () => {
      off();
      clearInterval(ping);
    });
  }

  /** The name the browser gave the file, percent-encoded in `X-File-Name` so any name fits in a header. */
  function uploadName(req: IncomingMessage): string {
    const raw = req.headers["x-file-name"];
    if (typeof raw !== "string" || raw === "") throw new HttpError(400, "send the file name in X-File-Name");
    try {
      return decodeURIComponent(raw);
    } catch {
      throw new HttpError(400, "X-File-Name is not valid");
    }
  }

  async function messageBody(req: IncomingMessage, withFiles = false): Promise<{ content: string; attachments: string[] }> {
    const body = await readJson(req);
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

    // A routine starts runs nobody is watching, so only the owner may change one, from the app's own page. A bot has no session, and
    // a call from its tools or a script does not come from the page: the browser marks a page's own request "same-origin", and a page cannot alter that mark.
    if (isRoutineWrite(req.method, path) && fetchSite !== "same-origin") throw new HttpError(403, "routines are changed from the Deorbital page, not from a bot or a script");

    const at = (method: string, pattern: string): RegExpExecArray | null =>
      req.method === method ? new RegExp(`^${pattern}$`).exec(path) : null;
    let m: RegExpExecArray | null;

    const asset = req.method === "GET" ? deps.assets[path] : undefined;
    if (asset) {
      res
        .writeHead(200, { "Content-Type": asset.type, "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", ...(asset.cache ? { "Cache-Control": asset.cache } : {}) })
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
      json(res, 200, bots.list(owner).map((b) => ({ id: b.id, name: b.name, model: b.selection.model, color: b.color, picture: toPictureView(b), setupState: b.setupState })));
    } else if (at("POST", "/api/bots")) {
      json(res, 201, await settings.createBot(owner, await readJson(req), abortOnClose(res)));
    } else if ((m = at("GET", `/api/bots/${ID}`))) {
      json(res, 200, settings.getBot(owner, m[1] as BotId));
    } else if ((m = at("PATCH", `/api/bots/${ID}`))) {
      json(res, 200, await settings.updateBot(owner, m[1] as BotId, await readJson(req), abortOnClose(res)));
    } else if ((m = at("PUT", `/api/bots/${ID}/picture`))) {
      const id = m[1] as BotId;
      const type = req.headers["content-type"] ?? "";
      json(res, 200, type.startsWith("application/json") ? settings.setBotPreset(owner, id, await readJson(req)) : settings.setBotUpload(owner, id, await readBody(req, MAX_PICTURE_BYTES + 1)));
    } else if ((m = at("DELETE", `/api/bots/${ID}/picture`))) {
      json(res, 200, settings.removeBotPicture(owner, m[1] as BotId));
    } else if ((m = at("GET", `/api/bots/${ID}/picture`))) {
      const picture = settings.readBotPicture(owner, m[1] as BotId);
      // The address changes with every new file (?v=), so a browser may keep this one. Nothing in the file runs: it is an image, and it is sent as one.
      res
        .writeHead(200, {
          "Content-Type": picture.type,
          "Content-Length": picture.bytes.length,
          "Cache-Control": "private, max-age=31536000, immutable",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Content-Type-Options": "nosniff",
        })
        .end(picture.bytes);
    } else if (at("GET", "/api/picture-generator")) {
      json(res, 200, await pictureAi().status(owner, abortOnClose(res)));
    } else if (at("POST", "/api/picture-generator")) {
      json(res, 200, await pictureAi().generate(owner, await readJson(req), abortOnClose(res)));
    } else if ((m = at("PUT", `/api/bots/${ID}/effort`))) {
      json(res, 200, await settings.setBotEffort(owner, m[1] as BotId, await readJson(req), abortOnClose(res)));
    } else if ((m = at("DELETE", `/api/bots/${ID}`))) {
      json(res, 200, settings.removeBot(owner, m[1] as BotId));
    } else if (at("GET", "/api/search")) {
      const q = url.searchParams.get("q") ?? "";
      if (q.length > 200) throw new HttpError(400, "search for at most 200 characters");
      json(res, 200, search.search(owner, q));
    } else if (at("GET", "/api/skills")) {
      if (!deps.skills) throw new HttpError(404, "not found");
      json(res, 200, deps.skills.list());
    } else if (at("GET", "/api/attachment-limits")) {
      json(res, 200, chat.limits);
    } else if (at("GET", "/api/providers")) {
      json(res, 200, settings.listProviders(owner));
    } else if (at("GET", "/api/acp/presets")) {
      json(res, 200, settings.acpPresets());
    } else if (at("GET", "/api/acp/registry")) {
      const q = url.searchParams.get("q") ?? "";
      if (q.length > 200) throw new HttpError(400, "search for at most 200 characters");
      json(res, 200, await settings.searchAcpRegistry(q));
    } else if (at("POST", "/api/providers")) {
      json(res, 201, await settings.addProvider(owner, await readJson(req), abortOnClose(res)));
    } else if ((m = at("PUT", `/api/providers/${ID}`))) {
      json(res, 200, settings.setProviderEnabled(owner, m[1] as ProviderId, await readJson(req)));
    } else if (at("PUT", "/api/settings/default-provider")) {
      json(res, 200, settings.setDefaultProvider(owner, await readJson(req)));
    } else if (at("GET", "/api/about")) {
      if (!deps.about) throw new HttpError(404, "not found");
      json(res, 200, deps.about());
    } else if (at("GET", "/api/update")) {
      json(res, 200, await updatesApi().status());
    } else if (at("POST", "/api/update/check")) {
      json(res, 200, await updatesApi().check());
    } else if (at("GET", "/api/update/progress")) {
      json(res, 200, { run: updatesApi().progress() });
    } else if (at("POST", "/api/update")) {
      json(res, 202, await updatesApi().apply(await readJson(req)));
    } else if (at("GET", "/api/speech")) {
      json(res, 200, speechApi().view(owner));
    } else if (at("POST", "/api/transcribe")) {
      speechApi().ready(owner); // before the upload: no model, or a recording already running, needs no 58 MB read
      const declared = Number(req.headers["content-length"]);
      if (declared > MAX_WAV_BYTES) {
        res.setHeader("Connection", "close");
        throw new HttpError(413, "That recording is longer than 30 minutes.");
      }
      json(res, 200, await speechApi().transcribe(owner, await readBody(req, MAX_WAV_BYTES)));
    } else if (at("PUT", "/api/speech/model")) {
      json(res, 200, speechApi().use(owner, await readJson(req)));
    } else if ((m = at("POST", `/api/speech/models/${SPEECH_MODEL}/download`))) {
      json(res, 202, speechApi().download(owner, m[1]!));
    } else if ((m = at("POST", `/api/speech/models/${SPEECH_MODEL}/cancel`))) {
      json(res, 200, speechApi().cancel(owner, m[1]!));
    } else if ((m = at("DELETE", `/api/speech/models/${SPEECH_MODEL}`))) {
      json(res, 200, speechApi().remove(owner, m[1]!));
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
    } else if (at("POST", "/api/mcp/sign-in/complete")) {
      json(res, 200, await mcpSignInApi().complete(owner, auth.sessionKey(req)!, await readJson(req)));
    } else if (at("POST", "/api/mcp/sign-in/cancel")) {
      json(res, 200, mcpSignInApi().cancel(owner, auth.sessionKey(req)!));
    } else if (at("GET", "/api/mcp/sign-in/callback")) {
      const session = auth.sessionKey(req)!;
      await mcpSignInApi().callback(owner, session, url.searchParams);
      res.writeHead(303, { Location: mcpSignInApi().returnPath(session), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).end();
    } else if (at("GET", "/api/mcp/sign-in/result")) {
      json(res, 200, { result: mcpSignInApi().result(auth.sessionKey(req)!, url.searchParams.get("peek") === "1") });
    } else if ((m = at("DELETE", `/api/providers/${ID}`))) {
      settings.removeProvider(owner, m[1] as ProviderId);
      json(res, 200, { removed: m[1] });
    } else if ((m = at("PUT", `/api/providers/${ID}/key`))) {
      json(res, 200, await settings.setProviderKey(owner, m[1] as ProviderId, await readJson(req), abortOnClose(res)));
    } else if ((m = at("DELETE", `/api/providers/${ID}/key`))) {
      json(res, 200, settings.clearProviderKey(owner, m[1] as ProviderId));
    } else if ((m = at("PUT", `/api/providers/${ID}/default-model`))) {
      json(res, 200, settings.setDefaultModel(owner, m[1] as ProviderId, await readJson(req)));
    } else if ((m = at("DELETE", `/api/providers/${ID}/default-model`))) {
      json(res, 200, settings.setDefaultModel(owner, m[1] as ProviderId, { model: null }));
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
    } else if (at("GET", "/api/schedules/next")) {
      json(res, 200, schedules.preview(url.searchParams.get("cron") ?? ""));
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
    } else if ((m = at("GET", `/api/bots/${ID}/rules`))) {
      json(res, 200, approvals.rules(owner, m[1] as BotId));
    } else if ((m = at("PUT", `/api/bots/${ID}/rules/([a-z_]+)`))) {
      json(res, 200, approvals.setRule(owner, m[1] as BotId, m[2]!, await readJson(req)));
    } else if ((m = at("DELETE", `/api/bots/${ID}/rules/([a-z_]+)`))) {
      json(res, 200, approvals.clearRule(owner, m[1] as BotId, m[2]!));
    } else if ((m = at("GET", `/api/bots/${ID}/proposals`))) {
      json(res, 200, await improveApi().proposals(owner, m[1] as BotId));
    } else if ((m = at("POST", `/api/bots/${ID}/review`))) {
      json(res, 200, await improveApi().review(owner, m[1] as BotId, abortOnClose(res)));
    } else if ((m = at("PATCH", "/api/proposals/([0-9]+)"))) {
      json(res, 200, await improveApi().edit(owner, Number(m[1]), await readJson(req)));
    } else if ((m = at("POST", "/api/proposals/([0-9]+)/accept"))) {
      json(res, 200, await improveApi().accept(owner, Number(m[1])));
    } else if ((m = at("POST", "/api/proposals/([0-9]+)/reject"))) {
      json(res, 200, await improveApi().reject(owner, Number(m[1])));
    } else if ((m = at("POST", `/api/bots/${ID}/wake`))) {
      if (!deps.wake) throw new HttpError(404, "not found");
      json(res, 202, deps.wake.wake(owner, m[1] as BotId, { headers: req.headers, path, body: await readBody(req) }));
    } else if ((m = at("GET", `/api/bots/${ID}/memories`))) {
      json(res, 200, memories.list(owner, m[1] as BotId, url.searchParams.get("q") ?? undefined));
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
      await answerTurn(url, res, (opts) => chat.send(owner, id, content, { ...opts, attachments }));
    } else if ((m = at("POST", `/api/conversations/${ID}/attachments`))) {
      const declared = Number(req.headers["content-length"]);
      if (declared > chat.limits.maxBytes) {
        res.setHeader("Connection", "close"); // do not read the rest of a file that is already too big
        throw new HttpError(413, `the file is larger than ${chat.limits.maxBytes} bytes`);
      }
      const id = m[1] as ConversationId;
      const saved = await chat.stage(owner, id, uploadName(req), req);
      // A file the browser never heard about cannot be sent or removed, so it must not stay waiting.
      const drop = (): void => void chat.unstage(owner, id, saved.path);
      if (res.closed || res.destroyed) return drop();
      res.once("close", () => {
        if (!res.writableFinished) drop();
      });
      json(res, 201, saved);
    } else if ((m = at("GET", `/api/conversations/${ID}/attachments`))) {
      json(res, 200, chat.staged(owner, m[1] as ConversationId));
    } else if ((m = at("DELETE", `/api/conversations/${ID}/attachments`))) {
      const removed = chat.unstage(owner, m[1] as ConversationId, url.searchParams.get("path") ?? "");
      if (!removed) throw new HttpError(404, "no such attached file");
      json(res, 200, { removed: true });
    } else if ((m = at("POST", `/api/conversations/${ID}/regenerate`))) {
      const id = m[1] as ConversationId;
      await answerTurn(url, res, (opts) => chat.regenerate(owner, id, opts));
    } else if ((m = at("POST", `/api/conversations/${ID}/messages/([0-9]+)/edit`))) {
      const [id, messageId] = [m[1] as ConversationId, Number(m[2])];
      const { content } = await messageBody(req);
      await answerTurn(url, res, (opts) => chat.edit(owner, id, messageId, content, opts));
    } else if ((m = at("POST", `/api/conversations/${ID}/stop`))) {
      const turn = url.searchParams.get("turn");
      if (turn !== null && !/^[0-9]+$/.test(turn)) throw new HttpError(400, "turn must be a message id");
      json(res, 200, { stopped: chat.stop(owner, m[1] as ConversationId, turn === null ? undefined : Number(turn)) });
    } else if (at("GET", "/api/events")) {
      replyEvents(res);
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

  // Node ends any request still being received after 5 minutes. A 100 MB upload on a slow link needs longer.
  return createServer({ requestTimeout: UPLOAD_TIMEOUT_MS }, (req, res) => {
    route(req, res).catch((err: unknown) => {
      if (res.closed || res.destroyed) return; // the browser went away mid-request: nobody to answer, and not a bug
      if (res.headersSent) return void res.end();
      if (err instanceof HttpError) return json(res, err.status, { ...err.extra, error: err.message });
      if (err instanceof ImportRejected) return json(res, 400, { error: err.message });
      if (err instanceof ChatError) return json(res, STATUS[err.code] ?? 500, { error: err.message });
      console.error(`${req.method} ${req.url}:`, err); // a bug, not the user's mistake: keep the detail here
      json(res, 500, { error: "something went wrong on the server" });
    });
  });
}
