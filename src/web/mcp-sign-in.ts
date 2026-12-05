import type { OwnerId } from "../db/owner.ts";
import { ClientIdNeeded } from "../mcp/clients.ts";
import { DiscoveryError } from "../mcp/discovery.ts";
import type { Loopback, LoopbackListener } from "../mcp/loopback.ts";
import { SignInError, SignInGone, type SignIn } from "../mcp/signin.ts";
import { isRecord } from "../providers/types.ts";
import { HttpError } from "./http.ts";

export const CALLBACK_PATH = "/api/mcp/sign-in/callback";

export type McpSignInDeps = {
  signIn: Pick<SignIn, "start" | "finish"> & Partial<Pick<SignIn, "cancel">>;
  /** Opens the loopback address a sign-in with Deorbital's own Desktop client returns to. Without it, that sign-in cannot start. */
  loopback?: LoopbackListener;
  /** The address the owner's browser reaches Deorbital at, if it is not the address the request came to (behind a proxy). */
  publicUrl?: string;
  /** A token was just stored for `serverUrl`: connect the owner's saved servers at that address again, so it is used now. */
  onSignedIn?: (owner: OwnerId, serverUrl: string) => Promise<void>;
};

/** How a sign-in ended, in one plain sentence, and the server it was for when that is known. Never holds a token. */
export type CallbackResult = { ok: boolean; message: string; serverUrl: string | null };

/** Where the browser goes after a sign-in: back to the page that started it. Only these two, so a request cannot pick any address. */
export const RETURN_PATHS = { settings: "/settings#/settings/servers", marketplace: "/marketplace" } as const;

/** The last few sessions' results wait at most this long for Settings to read them. */
const RESULT_TTL_MS = 10 * 60_000;
const MAX_RESULTS = 50;

/** The calls behind signing in to a remote MCP server. Each needs the owner's own signed-in session. */
export function createMcpSignInApi({ signIn, loopback, publicUrl, onSignedIn }: McpSignInDeps, now: () => number = Date.now) {
  // The callback sends the browser back to Settings, which reads how the sign-in ended from here, once. The words stay out of
  // the address, so a link cannot make Settings show a message of someone else's choosing.
  const results = new Map<string, CallbackResult & { at: number }>();
  const returns = new Map<string, { path: string; at: number }>();
  const keep = (session: string, result: CallbackResult): CallbackResult => {
    results.delete(session);
    results.set(session, { ...result, at: now() });
    for (const [old, r] of results) if (results.size > MAX_RESULTS || r.at + RESULT_TTL_MS <= now()) results.delete(old);
    return result;
  };

  // The sign-in each session is waiting on, so a pasted code finds its state and a new sign-in closes the old one's listener.
  const awaiting = new Map<string, { state: string; loopback?: Loopback }>();
  const stopWaiting = (session: string): void => {
    awaiting.get(session)?.loopback?.close();
    awaiting.delete(session);
  };

  /** The browser's return, from the callback route, the loopback listener or a pasted address. `gone` is true when the state was not one waiting, so nothing was used up. */
  async function callback(owner: OwnerId, session: string, query: URLSearchParams): Promise<CallbackResult & { gone: boolean }> {
    let serverUrl: string;
    try {
      ({ serverUrl } = await signIn.finish(owner, session, { code: query.get("code"), state: query.get("state"), error: query.get("error"), error_description: query.get("error_description") }));
    } catch (err) {
      const gone = err instanceof SignInGone;
      if (!gone) stopWaiting(session);
      // A second hit with a state already used (a reload, a prefetch) must not replace the sign-in that finished.
      const done = results.get(session);
      if (gone && done?.ok && done.at + RESULT_TTL_MS > now()) return { ok: done.ok, message: done.message, serverUrl: done.serverUrl, gone };
      if (err instanceof SignInError) return { ...keep(session, { ok: false, message: err.message, serverUrl: err.serverUrl ?? null }), gone };
      if (err instanceof DiscoveryError) return { ...keep(session, { ok: false, message: err.message, serverUrl: null }), gone };
      throw err;
    }
    stopWaiting(session);
    await onSignedIn?.(owner, serverUrl);
    return { ...keep(session, { ok: true, message: `Signed in to ${serverUrl}.`, serverUrl }), gone: false };
  }

  return {
    /**
     * Body `{ serverUrl, clientId?, clientSecret?, scopes?, returnTo? }`. Returns the address to send the owner's browser to, and
     * `flow`: "loopback" when the browser comes back to this computer's own listener, "web" when it comes back to the callback route.
     * The secret is never sent back.
     */
    async start(owner: OwnerId, session: string, host: string | undefined, body: unknown): Promise<{ authorizationUrl: string; clientIdSource: string; flow: "loopback" | "web" }> {
      if (!isRecord(body) || typeof body.serverUrl !== "string") throw new HttpError(400, "send a serverUrl");
      if (body.clientId !== undefined && typeof body.clientId !== "string") throw new HttpError(400, "clientId must be text");
      if (body.clientSecret !== undefined && typeof body.clientSecret !== "string") throw new HttpError(400, "clientSecret must be text");
      if (body.scopes !== undefined && !(Array.isArray(body.scopes) && body.scopes.every((s) => typeof s === "string"))) throw new HttpError(400, "scopes must be a list of text");
      if (body.returnTo !== undefined && (typeof body.returnTo !== "string" || !Object.hasOwn(RETURN_PATHS, body.returnTo))) throw new HttpError(400, "returnTo must be settings or marketplace");
      const origin = publicUrl ?? (host ? `http://${host}` : undefined);
      if (!origin) throw new HttpError(400, "the request has no host, so the callback address cannot be worked out");
      const redirectUri = new URL(CALLBACK_PATH, origin).href;
      returns.delete(session);
      if (body.returnTo === "marketplace") {
        returns.set(session, { path: RETURN_PATHS.marketplace, at: now() });
        for (const [old, r] of returns) if (returns.size > MAX_RESULTS || r.at + RESULT_TTL_MS <= now()) returns.delete(old);
      }
      stopWaiting(session);
      results.delete(session); // an earlier attempt's answer is not this one's
      const opened: { listener?: Loopback } = {};
      try {
        const started = await signIn.start(owner, session, {
          serverUrl: body.serverUrl,
          redirectUri,
          clientId: body.clientId as string | undefined,
          clientSecret: body.clientSecret as string | undefined,
          scopes: body.scopes as string[] | undefined,
          loopback: loopback && (async () => {
            opened.listener = await loopback.listen(async (query) => {
              const r = await callback(owner, session, query);
              return { ok: r.ok, message: r.message, finished: !r.gone };
            });
            return opened.listener.redirectUri;
          }),
        });
        awaiting.set(session, { state: new URL(started.authorizationUrl).searchParams.get("state") ?? "", loopback: opened.listener });
        for (const [old] of awaiting) if (awaiting.size > MAX_RESULTS) stopWaiting(old);
        return started;
      } catch (err) {
        opened.listener?.close();
        if (err instanceof ClientIdNeeded) throw new HttpError(400, err.message, { code: "client-id-needed" });
        if (err instanceof DiscoveryError || err instanceof SignInError) throw new HttpError(400, err.message);
        throw err;
      }
    },

    /** The browser's return from the server. Never throws for a sign-in that did not finish: the result says why. */
    async callback(owner: OwnerId, session: string, query: URLSearchParams): Promise<CallbackResult> {
      const { gone: _gone, ...result } = await callback(owner, session, query);
      return result;
    },

    /**
     * Body `{ redirect }`: what the owner pastes when the browser could not come back by itself (it was on another computer): the
     * address it ended on, a query string, or just the code. Answers how the sign-in ended. Never throws for one that did not finish.
     */
    async complete(owner: OwnerId, session: string, body: unknown): Promise<{ ok: boolean; message: string }> {
      if (!isRecord(body) || typeof body.redirect !== "string") throw new HttpError(400, "paste the address the browser ended on, or its code");
      const text = body.redirect.trim();
      if (text === "" || text.length > 4096) throw new HttpError(400, "paste the address the browser ended on, or its code");
      let query: URLSearchParams;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
        try {
          query = new URL(text).searchParams;
        } catch {
          throw new HttpError(400, "that is not a complete address");
        }
      } else if (/(^|[?&])(code|error)=/.test(text)) {
        query = new URLSearchParams(text.replace(/^\?/, ""));
      } else {
        query = new URLSearchParams({ code: text, state: awaiting.get(session)?.state ?? "" });
      }
      const { ok, message } = await callback(owner, session, query);
      return { ok, message };
    },

    /** The owner pressed Cancel: stop waiting for this session's sign-in, so a late return stores nothing. */
    cancel(owner: OwnerId, session: string): { cancelled: true } {
      stopWaiting(session);
      signIn.cancel?.(owner, session);
      results.delete(session);
      return { cancelled: true };
    },

    /**
     * The page this session's last sign-in started from, to send the browser back to. Reading it clears it. The address says
     * `back=1`, so a page that opens in the tab the sign-in ended in reads the result without clearing it, and the page that is
     * waiting for it (in the desktop window, or the tab that opened the sign-in) still gets it.
     */
    returnPath(session: string): string {
      const r = returns.get(session);
      returns.delete(session);
      const url = new URL(r && r.at + RESULT_TTL_MS > now() ? r.path : RETURN_PATHS.settings, "http://deorbital.invalid");
      url.searchParams.set("back", "1");
      return url.pathname + url.search + url.hash;
    },

    /** How this session's last sign-in ended, or null. Reading it clears it, so a reload does not say it again, unless `peek`. */
    result(session: string, peek = false): CallbackResult | null {
      const r = results.get(session);
      if (!peek) results.delete(session);
      if (!r || r.at + RESULT_TTL_MS <= now()) return null;
      return { ok: r.ok, message: r.message, serverUrl: r.serverUrl };
    },
  };
}

export type McpSignInApi = ReturnType<typeof createMcpSignInApi>;
