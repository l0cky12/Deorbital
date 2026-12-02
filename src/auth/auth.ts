import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { inTransaction } from "../db/transaction.ts";
import { hashPassword, passwordProblem, verifyPassword } from "./password.ts";

/** What the session cookie holds: 32 random bytes in base64url. Only its sha256 is stored. */
export type SessionToken = string & { readonly __brand: "SessionToken" };

/** A session lasts this long from sign-in, then the owner signs in again. */
export const SESSION_MS = 30 * 24 * 3_600_000;

/**
 * Whether the web app asks for a session. `off` is the owner's opt-out, allowed only while the server listens on
 * loopback: every request then acts as the owner.
 */
export type SignInMode = { required: true } | { required: false };

/** Numeric addresses only: a name such as `localhost` is resolved by the system when the server binds, and could land anywhere. */
const LOOPBACK = new Set(["127.0.0.1", "::1"]);

/** The sign-in mode the environment asks for. Throws, so the server will not start, when the opt-out is set on a non-loopback HOST. */
export function signInMode(env: { DEORBITAL_NO_SIGN_IN?: string; HOST?: string }): SignInMode {
  if (env.DEORBITAL_NO_SIGN_IN !== "1") return { required: true };
  const host = env.HOST ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) {
    throw new Error(`DEORBITAL_NO_SIGN_IN=1 is only allowed when HOST is 127.0.0.1 or ::1, got "${host}". Remove it, or listen on loopback.`);
  }
  return { required: false };
}

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export type AuthOptions = SignInMode & { now?: () => Date };

/** The owner's password and sessions. Knows nothing of HTTP. */
export function createAuth(db: DatabaseSync, opts: AuthOptions) {
  const now = opts.now ?? (() => new Date());

  function storedHash(owner: OwnerId): string | undefined {
    const row = db.prepare("SELECT hash FROM owner_passwords WHERE owner_id = ?").get(owner) as { hash: string } | undefined;
    return row?.hash;
  }

  function signOutAll(owner: OwnerId): void {
    db.prepare("DELETE FROM sessions WHERE owner_id = ?").run(owner);
  }

  /**
   * Start a session, but only while `hash` is still the owner's password. The check and the insert are one
   * statement, so a password reset that lands while a sign-in is still hashing cannot be followed by a session.
   */
  function startSession(owner: OwnerId, hash: string): SessionToken | null {
    const token = randomBytes(32).toString("base64url") as SessionToken;
    const at = now();
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(at.toISOString());
    const started = db
      .prepare(
        `INSERT INTO sessions (token_hash, owner_id, created_at, expires_at)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM owner_passwords WHERE owner_id = ? AND hash = ?)`,
      )
      .run(hashToken(token), owner, at.toISOString(), new Date(at.getTime() + SESSION_MS).toISOString(), owner, hash);
    return started.changes === 0 ? null : token;
  }

  return {
    required: opts.required,

    hasPassword: (owner: OwnerId): boolean => storedHash(owner) !== undefined,

    /** Replace the owner's password and end every session, so a leaked one stops working. */
    async setPassword(owner: OwnerId, password: string): Promise<void> {
      const problem = passwordProblem(password);
      if (problem) throw new Error(problem);
      const hash = await hashPassword(password);
      inTransaction(db, () => {
        db.prepare(
          `INSERT INTO owner_passwords (owner_id, hash, set_at) VALUES (?, ?, ?)
           ON CONFLICT (owner_id) DO UPDATE SET hash = excluded.hash, set_at = excluded.set_at`,
        ).run(owner, hash, now().toISOString());
        signOutAll(owner);
      });
    },

    /**
     * The first password, with a session for the person who set it, or null when a password already exists.
     * The insert only happens while none does, so two setups at once cannot overwrite each other or a password
     * the recovery command just set.
     */
    async createFirstPassword(owner: OwnerId, password: string): Promise<SessionToken | null> {
      const problem = passwordProblem(password);
      if (problem) throw new Error(problem);
      const hash = await hashPassword(password);
      return inTransaction(db, () => {
        const inserted = db
          .prepare("INSERT INTO owner_passwords (owner_id, hash, set_at) VALUES (?, ?, ?) ON CONFLICT (owner_id) DO NOTHING")
          .run(owner, hash, now().toISOString());
        return inserted.changes === 0 ? null : startSession(owner, hash);
      });
    },

    /** A new session's token when `password` is the owner's, else null. Clears out expired sessions on the way. */
    async signIn(owner: OwnerId, password: string): Promise<SessionToken | null> {
      const stored = storedHash(owner);
      if (stored === undefined || !(await verifyPassword(password, stored))) return null;
      return startSession(owner, stored);
    },

    /** Whose session `token` is, or null when it is unknown, ended or expired. */
    ownerOf(token: string): OwnerId | null {
      if (!TOKEN_SHAPE.test(token)) return null;
      const row = db.prepare("SELECT owner_id FROM sessions WHERE token_hash = ? AND expires_at > ?").get(hashToken(token), now().toISOString()) as
        | { owner_id: OwnerId }
        | undefined;
      return row?.owner_id ?? null;
    },

    signOut(token: string): void {
      db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
    },

    signOutAll,
  };
}

export type Auth = ReturnType<typeof createAuth>;
