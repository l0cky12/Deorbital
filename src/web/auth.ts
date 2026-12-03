import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { SESSION_MS, type Auth } from "../auth/auth.ts";
import { createLimiter, type Limiter } from "../auth/limiter.ts";
import { PASSWORD_MAX_CHARS, passwordProblem } from "../auth/password.ts";
import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import { HttpError, json, readJson } from "./http.ts";

/** How many password hashes may run at once, all addresses together. */
const MAX_HASHES_AT_ONCE = 4;

export const SESSION_COOKIE = "deorbital_session";

/** No 0/O or 1/I/L, so the code reads off a terminal without doubt. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** A one-time code for first-run setup, printed to the terminal only: `XXXXX-XXXXX`, about 49 bits. */
export function newSetupCode(): string {
  const pick = () => Array.from({ length: 5 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
  return `${pick()}-${pick()}`;
}

/** Case, spaces and dashes do not matter when the owner types the code. */
const normalizeCode = (code: string): string => code.toUpperCase().replace(/[\s-]/g, "");
const digest = (s: string): Buffer => createHash("sha256").update(s).digest();

function sessionToken(req: IncomingMessage): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === SESSION_COOKIE) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** HTTPS straight to Node, or through a proxy that says so. Only decides the cookie's `Secure` flag. */
function overHttps(req: IncomingMessage): boolean {
  const proto = req.headers["x-forwarded-proto"];
  return (req.socket as TLSSocket).encrypted === true || (typeof proto === "string" && proto.split(",")[0]!.trim() === "https");
}

function sessionCookie(req: IncomingMessage, value: string, maxAgeS: number): string {
  const parts = [`${SESSION_COOKIE}=${value}`, "HttpOnly", "SameSite=Strict", "Path=/", `Max-Age=${maxAgeS}`];
  if (overHttps(req)) parts.push("Secure");
  return parts.join("; ");
}

function signedInResponse(req: IncomingMessage, res: ServerResponse, token: string): void {
  res.setHeader("Set-Cookie", sessionCookie(req, token, Math.floor(SESSION_MS / 1000)));
  json(res, 200, { signedIn: true });
}

function signedOutResponse(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader("Set-Cookie", sessionCookie(req, "", 0));
  json(res, 200, { signedIn: false });
}

export const addressOf = (req: IncomingMessage): string => req.socket.remoteAddress ?? "";

/**
 * Takes one try from the caller's address before the answer is checked, and answers 429 (returning true) when the
 * address must wait. The try is counted up front, not after the check: a burst of parallel guesses would otherwise
 * all pass the wait check before the first one finished. A right answer clears the address's count with `limiter.succeed`.
 */
export function heldBack(limiter: Limiter, req: IncomingMessage, res: ServerResponse): boolean {
  const wait = limiter.wait(addressOf(req));
  if (wait === 0) {
    limiter.fail(addressOf(req));
    return false;
  }
  res.setHeader("Retry-After", String(wait));
  json(res, 429, { error: `Too many wrong attempts. Try again in ${wait} second${wait === 1 ? "" : "s"}.`, retryAfter: wait });
  return true;
}

export type AuthApiDeps = {
  auth: Auth;
  owner: OwnerId;
  /** Shared by sign-in and first-run setup. */
  limiter?: Limiter;
  /** Printed at startup when no password exists. Without it, only `npm run reset-password` can set the first one. */
  setupCode?: string;
};

/** Sign-in, first-run setup and sign-out over HTTP, plus the session check the server runs on every request. */
export function createAuthApi({ auth, owner, limiter = createLimiter(), setupCode }: AuthApiDeps) {
  const signedIn: (req: IncomingMessage) => boolean = auth.required
    ? (req) => {
        const token = sessionToken(req);
        return token !== undefined && auth.ownerOf(token) === owner;
      }
    : () => true; // the owner opted out on loopback: every request acts as the owner

  /** Each check or setup hashes with scrypt (128 MiB, about 0.4 s). Past this many at once, more would only queue behind them. */
  let hashesRunning = 0;
  /** Refuses a new attempt while the hashes are all busy. Asked before the address is charged, so a refusal costs it nothing. */
  function assertHashSlot(): void {
    if (hashesRunning >= MAX_HASHES_AT_ONCE) throw new HttpError(503, "Deorbital is busy checking passwords. Try again in a moment.");
  }
  async function hashing<T>(work: () => Promise<T>): Promise<T> {
    hashesRunning += 1;
    try {
      return await work();
    } finally {
      hashesRunning -= 1;
    }
  }

  async function stringField(req: IncomingMessage, name: string): Promise<string> {
    const body = await readJson(req);
    const value = isRecord(body) ? body[name] : undefined;
    if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`);
    return value;
  }

  return {
    signedIn,

    /**
     * Something that names this request's session without being the session's secret: a hash of the cookie's token. Undefined
     * when the request is not signed in. With sign-in turned off every request is the owner's, so they share one key.
     */
    sessionKey(req: IncomingMessage): string | undefined {
      if (!auth.required) return "no-sign-in";
      const token = sessionToken(req);
      return token !== undefined && signedIn(req) ? createHash("sha256").update("session-key:" + token).digest("hex") : undefined;
    },

    status: (req: IncomingMessage) => ({ signInRequired: auth.required, setupNeeded: !auth.hasPassword(owner), signedIn: signedIn(req) }),

    /** Body `{"password": "..."}`. */
    async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const password = await stringField(req, "password");
      if (!auth.hasPassword(owner)) throw new HttpError(409, "no password is set yet: use the setup code from the terminal");
      assertHashSlot();
      if (heldBack(limiter, req, res)) return;
      const token = [...password].length > PASSWORD_MAX_CHARS ? null : await hashing(() => auth.signIn(owner, password));
      if (token === null) throw new HttpError(401, "wrong password");
      limiter.succeed(addressOf(req));
      signedInResponse(req, res, token);
    },

    /** Body `{"code": "...", "password": "..."}`: the code printed at startup, and the first password. */
    async setup(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (auth.hasPassword(owner)) throw new HttpError(409, "a password is already set: sign in instead");
      const body = await readJson(req);
      if (!isRecord(body) || typeof body.code !== "string" || typeof body.password !== "string") {
        throw new HttpError(400, "send the setup code and a password");
      }
      const problem = passwordProblem(body.password);
      if (problem) throw new HttpError(400, problem);
      assertHashSlot();
      if (heldBack(limiter, req, res)) return;
      if (setupCode === undefined) throw new HttpError(401, "setup is closed: run npm run reset-password to set the password");
      if (!timingSafeEqual(digest(normalizeCode(body.code)), digest(normalizeCode(setupCode)))) throw new HttpError(401, "wrong setup code");
      limiter.succeed(addressOf(req));
      const token = await hashing(() => auth.createFirstPassword(owner, body.password as string));
      if (token === null) throw new HttpError(409, "a password is already set: sign in instead");
      signedInResponse(req, res, token);
    },

    logout(req: IncomingMessage, res: ServerResponse): void {
      const token = sessionToken(req);
      if (token !== undefined) auth.signOut(token);
      signedOutResponse(req, res);
    },

    logoutAll(req: IncomingMessage, res: ServerResponse): void {
      auth.signOutAll(owner);
      signedOutResponse(req, res);
    },
  };
}

export type AuthApi = ReturnType<typeof createAuthApi>;
