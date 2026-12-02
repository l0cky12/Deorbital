import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { recordOwnerAction } from "../activity/log.ts";
import { denyPending } from "../approvals/approvals.ts";
import type { OwnerId } from "../db/owner.ts";
import { inTransaction } from "../db/transaction.ts";
import type { DeviceId, Devices } from "../devices/devices.ts";
import { COMPUTER_TOOL, LinkError, type ActionOutcome, type Link, type LinkStream } from "../devices/link.ts";
import {
  freshTimestampMs,
  HELLO_HEADER,
  parseHello,
  SEQUENCE_HEADER,
  SIGNATURE_HEADER,
  signaturesMatch,
  signLink,
  TIMESTAMP_HEADER,
} from "../devices/link-signature.ts";
import { isRecord } from "../providers/types.ts";
import { HttpError, json, parseJson, readBody } from "./http.ts";

/** A result may carry a screenshot. */
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const KEEPALIVE_MS = 20_000;
const PING_TIMEOUT_MS = 15_000;

type Headers = Record<string, string | string[] | undefined>;

function signedHeaders(headers: Headers): { timestamp: string; signature: string; seq: number } {
  const { [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: signature, [SEQUENCE_HEADER]: sequence } = headers;
  if (typeof timestamp !== "string" || typeof signature !== "string" || typeof sequence !== "string") throw new HttpError(401, "unsigned request");
  const seq = /^[1-9][0-9]{0,15}$/.test(sequence) ? Number(sequence) : NaN;
  if (!Number.isSafeInteger(seq)) throw new HttpError(401, "the sequence number must be a whole number, 1 or more");
  return { timestamp, signature, seq };
}

function outcomeOf(body: unknown): { id: string; outcome: ActionOutcome } {
  if (isRecord(body) && typeof body.id === "string") {
    if ("result" in body && !("error" in body)) return { id: body.id, outcome: { result: body.result } };
    if (typeof body.error === "string" && !("result" in body)) return { id: body.id, outcome: { error: body.error } };
  }
  throw new HttpError(400, 'send {"id", "result"} or {"id", "error"}, with the error as text');
}

export type LinkDeps = {
  db: DatabaseSync;
  devices: Pick<Devices, "credentials" | "seen" | "list">;
  link: Link;
  now?: () => Date;
  /** How long a ping waits for the laptop. */
  pingTimeoutMs?: number;
};

/**
 * The two routes a paired laptop calls, with no session, and the owner's kill switch and ping. A laptop signs every
 * request with its own key (see `signLink`), and each check below must pass in this order.
 */
export function createLinkApi({ db, devices, link, now = () => new Date(), pingTimeoutMs = PING_TIMEOUT_MS }: LinkDeps) {
  const paired = (id: DeviceId): { owner: OwnerId; secret: string } => {
    const credentials = devices.credentials(id);
    if (!credentials) throw new HttpError(401, "this laptop is not paired");
    return credentials;
  };

  /** Throws unless the laptop signed this body, just now, with a sequence number above every one it has used. */
  function verify(id: DeviceId, signed: ReturnType<typeof signedHeaders>, body: Buffer): { owner: OwnerId; secret: string } {
    const credentials = paired(id);
    const { timestamp, signature, seq } = signed;
    if (!signaturesMatch(signature, signLink(credentials.secret, { direction: "to-server", deviceId: id, seq, timestamp }, body))) throw new HttpError(401, "bad signature");
    if (freshTimestampMs(timestamp, now()) === undefined) throw new HttpError(401, "stale or malformed timestamp");
    const taken = link.accept(id, credentials.owner, seq);
    if (!taken.accepted) throw new HttpError(409, `sequence number ${seq} is not above ${taken.last}, the last one accepted from this laptop`);
    devices.seen(id);
    return credentials;
  }

  return {
    /** A laptop opens its stream of actions, as server-sent events. It signs its hello header as the body. */
    open(id: DeviceId, req: IncomingMessage, res: ServerResponse): void {
      const signed = signedHeaders(req.headers);
      const helloText = req.headers[HELLO_HEADER];
      if (typeof helloText !== "string") throw new HttpError(400, `send the laptop's platform and screen size in the ${HELLO_HEADER} header`);
      const hello = parseHello(helloText);
      if ("invalid" in hello) throw new HttpError(400, hello.invalid); // before the sequence number is taken, so a client's mistake does not use it up
      const credentials = verify(id, signed, Buffer.from(helloText));
      res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" });
      res.flushHeaders();
      const stream: LinkStream = {
        send: (frame) => void res.write(`id: ${frame.seq}\ndata: ${JSON.stringify(frame)}\n\n`),
        close: () => void res.end(),
      };
      const keepalive = setInterval(() => res.write(": ping\n\n"), KEEPALIVE_MS); // so a proxy keeps an idle stream open
      keepalive.unref();
      res.on("close", () => {
        clearInterval(keepalive);
        link.closed(id, stream);
      });
      link.open(id, credentials, stream, hello);
    },

    /** A laptop posts the result of the action it was sent. 409 for an action that is not the one in flight on it. */
    async result(id: DeviceId, req: IncomingMessage): Promise<{ id: string }> {
      const signed = signedHeaders(req.headers);
      paired(id); // before the body is read, so a stranger cannot make the server hold 8 MiB
      const body = await readBody(req, MAX_RESULT_BYTES);
      verify(id, signed, body);
      const { id: actionId, outcome } = outcomeOf(parseJson(body));
      if (!link.result(id, actionId, outcome)) throw new HttpError(409, "the server is not waiting for this action's result");
      return { id: actionId };
    },

    /** The kill switch. It also denies the owner's pending approvals for the computer tool. */
    stop(owner: OwnerId): { stoppedActions: number; deniedApprovals: number; laptopsTold: number } {
      const { stoppedActions, laptopsTold } = link.stopAll(owner);
      return inTransaction(db, () => {
        const counts = { stoppedActions, deniedApprovals: denyPending(db, { ownerId: owner, tool: COMPUTER_TOOL, now: now() }), laptopsTold };
        recordOwnerAction(db, { ownerId: owner, action: "link_stopped", detail: { ...counts, summary: "Stopped everything on the paired laptops." } });
        return counts;
      });
    },

    /** The owner's check that a laptop answers: one `ping` action, sent and answered over the link. */
    async ping(owner: OwnerId, id: DeviceId): Promise<{ result: unknown; ms: number }> {
      if (!devices.list(owner).some((d) => d.id === id)) throw new HttpError(404, "no such laptop");
      const started = performance.now();
      try {
        const session = link.session(owner, id);
        try {
          const result = await session.act({ type: "ping" }, { signal: AbortSignal.timeout(pingTimeoutMs) });
          return { result, ms: Math.round(performance.now() - started) };
        } finally {
          session.end();
        }
      } catch (err) {
        if (!(err instanceof LinkError)) throw err;
        if (err.code === "aborted") throw new HttpError(504, `the laptop did not answer in ${pingTimeoutMs / 1000} seconds`);
        throw new HttpError(409, err.code === "failed" ? `the laptop answered with an error: ${err.message}` : err.message);
      }
    },
  };
}

export type LinkApi = ReturnType<typeof createLinkApi>;
