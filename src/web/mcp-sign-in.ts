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
};

/** What the callback page says: whether the sign-in finished, and one plain sentence. */
export type CallbackResult = { ok: boolean; message: string };

/** The two calls behind signing in to a remote MCP server. Both need the owner's own signed-in session. */
export function createMcpSignInApi({ signIn, publicUrl }: McpSignInDeps) {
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

    /** The browser's return from the server. Never throws for a sign-in that did not finish: the page says why. */
    async callback(owner: OwnerId, session: string, query: URLSearchParams): Promise<CallbackResult> {
      try {
        const done = await signIn.finish(owner, session, { code: query.get("code"), state: query.get("state"), error: query.get("error"), error_description: query.get("error_description") });
        return { ok: true, message: `Signed in to ${done.serverUrl}.` };
      } catch (err) {
        if (err instanceof SignInError || err instanceof DiscoveryError) return { ok: false, message: err.message };
        throw err;
      }
    },
  };
}

export type McpSignInApi = ReturnType<typeof createMcpSignInApi>;
