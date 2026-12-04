import type { OwnerId } from "../db/owner.ts";
import { ClientIdNeeded } from "../mcp/clients.ts";
import { DiscoveryError } from "../mcp/discovery.ts";
import { SignInError, type SignIn } from "../mcp/signin.ts";
import { isRecord } from "../providers/types.ts";
import { HttpError } from "./http.ts";

export const CALLBACK_PATH = "/api/mcp/sign-in/callback";

export type McpSignInDeps = {
  signIn: Pick<SignIn, "start" | "finish">;
  /** The address the owner's browser reaches Deorbital at, if it is not the address the request came to (behind a proxy). */
  publicUrl?: string;
  /** A token was just stored for `serverUrl`: connect the owner's saved servers at that address again, so it is used now. */
  onSignedIn?: (owner: OwnerId, serverUrl: string) => Promise<void>;
};

/** How a sign-in ended, in one plain sentence, and the server it was for when that is known. Never holds a token. */
export type CallbackResult = { ok: boolean; message: string; serverUrl: string | null };

/** The last few sessions' results wait at most this long for Settings to read them. */
const RESULT_TTL_MS = 10 * 60_000;
const MAX_RESULTS = 50;

/** The calls behind signing in to a remote MCP server. Each needs the owner's own signed-in session. */
export function createMcpSignInApi({ signIn, publicUrl, onSignedIn }: McpSignInDeps, now: () => number = Date.now) {
  // The callback sends the browser back to Settings, which reads how the sign-in ended from here, once. The words stay out of
  // the address, so a link cannot make Settings show a message of someone else's choosing.
  const results = new Map<string, CallbackResult & { at: number }>();
  const keep = (session: string, result: CallbackResult): CallbackResult => {
    results.delete(session);
    results.set(session, { ...result, at: now() });
    for (const [old, r] of results) if (results.size > MAX_RESULTS || r.at + RESULT_TTL_MS <= now()) results.delete(old);
    return result;
  };

  return {
    /** Body `{ serverUrl, clientId?, scopes? }`. Returns the address to send the owner's browser to. */
    async start(owner: OwnerId, session: string, host: string | undefined, body: unknown): Promise<{ authorizationUrl: string; clientIdSource: string }> {
      if (!isRecord(body) || typeof body.serverUrl !== "string") throw new HttpError(400, "send a serverUrl");
      if (body.clientId !== undefined && typeof body.clientId !== "string") throw new HttpError(400, "clientId must be text");
      if (body.scopes !== undefined && !(Array.isArray(body.scopes) && body.scopes.every((s) => typeof s === "string"))) throw new HttpError(400, "scopes must be a list of text");
      const origin = publicUrl ?? (host ? `http://${host}` : undefined);
      if (!origin) throw new HttpError(400, "the request has no host, so the callback address cannot be worked out");
      const redirectUri = new URL(CALLBACK_PATH, origin).href;
      try {
        return await signIn.start(owner, session, { serverUrl: body.serverUrl, redirectUri, clientId: body.clientId as string | undefined, scopes: body.scopes as string[] | undefined });
      } catch (err) {
        if (err instanceof ClientIdNeeded) throw new HttpError(400, err.message, { code: "client-id-needed" });
        if (err instanceof DiscoveryError || err instanceof SignInError) throw new HttpError(400, err.message);
        throw err;
      }
    },

    /** The browser's return from the server. Never throws for a sign-in that did not finish: the result says why. */
    async callback(owner: OwnerId, session: string, query: URLSearchParams): Promise<CallbackResult> {
      let serverUrl: string;
      try {
        ({ serverUrl } = await signIn.finish(owner, session, { code: query.get("code"), state: query.get("state"), error: query.get("error"), error_description: query.get("error_description") }));
      } catch (err) {
        if (err instanceof SignInError) return keep(session, { ok: false, message: err.message, serverUrl: err.serverUrl ?? null });
        if (err instanceof DiscoveryError) return keep(session, { ok: false, message: err.message, serverUrl: null });
        throw err;
      }
      await onSignedIn?.(owner, serverUrl);
      return keep(session, { ok: true, message: `Signed in to ${serverUrl}.`, serverUrl });
    },

    /** How this session's last sign-in ended, or null. Reading it clears it, so a reload does not say it again. */
    result(session: string): CallbackResult | null {
      const r = results.get(session);
      results.delete(session);
      if (!r || r.at + RESULT_TTL_MS <= now()) return null;
      return { ok: r.ok, message: r.message, serverUrl: r.serverUrl };
    },
  };
}

export type McpSignInApi = ReturnType<typeof createMcpSignInApi>;
