import { freshTimestampMs, HELLO_HEADER, linkHeaders, readFrame, type Hello, type LinkFrame } from "../src/devices/link-signature.ts";
import { readPairing, writePairing, type Pairing } from "./config.ts";

/** What the server sends a laptop. The action is checked by whoever carries it out. */
export type ServerMessage = { type: "action"; id: string; action: unknown } | { type: "stop" };

/** How long the server gets to take a result, so a dead network cannot hold a stopping client open. */
const ANSWER_TIMEOUT_MS = 30_000;

/** The link failed, or a message on it failed its checks. The message is for the owner. */
export class LinkClientError extends Error {}

async function serverError(res: Response): Promise<string> {
  const text = await res.text();
  try {
    return (JSON.parse(text) as { error?: string }).error ?? text;
  } catch {
    return text || res.statusText;
  }
}

function messageOf(says: unknown): ServerMessage | undefined {
  const m = says as Partial<{ type: string; id: string; action: unknown }> | null;
  if (m?.type === "stop") return { type: "stop" };
  if (m?.type === "action" && typeof m.id === "string" && "action" in m) return { type: "action", id: m.id, action: m.action };
  return undefined;
}

/**
 * This laptop's end of the signed link (see `signLink`). Every request is signed with the next sequence number, and
 * every server message must be signed for this laptop, numbered above the last one taken, and fresh. Both numbers
 * are saved with the pairing before they are used, so a restart never reuses one.
 */
export function createLinkClient(home: string, pairing: Pairing, now: () => Date = () => new Date()) {
  const url = new URL(`/api/devices/${pairing.deviceId}/link`, pairing.server);

  /** Saves the numbers, unless `pair` replaced this pairing while the client ran: writing then would undo it. */
  function save(): void {
    if (readPairing(home)?.deviceId !== pairing.deviceId) throw new LinkClientError("this laptop was paired again while the client ran. Start the client again to use the new pairing");
    writePairing(home, pairing);
  }

  function signed(body: string): Record<string, string> {
    pairing.sentSeq += 1;
    save();
    return linkHeaders(pairing.secret, pairing.deviceId, pairing.sentSeq, String(Math.floor(now().getTime() / 1000)), body);
  }

  function take(frame: LinkFrame): ServerMessage | undefined {
    const says = readFrame(pairing.secret, pairing.deviceId, frame);
    if (says === undefined) throw new LinkClientError("a message on the link was not signed by the server for this laptop");
    if (!Number.isSafeInteger(frame.seq) || frame.seq <= pairing.takenSeq) throw new LinkClientError(`a message on the link was numbered ${frame.seq}, not above ${pairing.takenSeq}: a replay`);
    if (freshTimestampMs(frame.timestamp, now()) === undefined) throw new LinkClientError("a message on the link was more than 5 minutes old, or this laptop's clock is wrong");
    pairing.takenSeq = frame.seq;
    save();
    return messageOf(says);
  }

  return {
    /**
     * Opens the stream, saying `hello`, and yields each server message once it passed its checks. Throws
     * LinkClientError when the server refuses the stream or a message fails a check. Ends when the stream ends.
     */
    async *open(hello: Hello, signal: AbortSignal): AsyncGenerator<ServerMessage> {
      const helloText = JSON.stringify(hello);
      const headers = { ...signed(helloText), [HELLO_HEADER]: helloText, Accept: "text/event-stream" };
      let res: Response;
      try {
        res = await fetch(url, { headers, signal });
      } catch (err) {
        if (signal.aborted) return;
        throw new LinkClientError(`cannot reach the server at ${pairing.server}: ${(err as Error).cause ?? (err as Error).message}`);
      }
      if (res.status !== 200) throw new LinkClientError(`the server refused the link (${res.status}): ${await serverError(res)}`);
      const decoder = new TextDecoder();
      let buffered = "";
      try {
        for await (const chunk of res.body!) {
          buffered += decoder.decode(chunk as Uint8Array, { stream: true });
          for (let end = buffered.indexOf("\n\n"); end >= 0; end = buffered.indexOf("\n\n")) {
            const data = buffered
              .slice(0, end)
              .split("\n")
              .find((line) => line.startsWith("data: "));
            buffered = buffered.slice(end + 2);
            if (!data) continue; // a keepalive
            const message = take(JSON.parse(data.slice(6)) as LinkFrame);
            if (message) yield message;
          }
        }
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof LinkClientError) throw err;
        throw new LinkClientError(`the link dropped: ${(err as Error).message}`);
      }
    },

    /** Sends the answer to an action. Resolves with the server's refusal as text, or undefined when it took it. */
    async answer(id: string, result: unknown, signal: AbortSignal): Promise<string | undefined> {
      const body = JSON.stringify({ id, result });
      const res = await fetch(url, { method: "POST", headers: { ...signed(body), "Content-Type": "application/json" }, body, signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_TIMEOUT_MS)]) });
      return res.ok ? (await res.body?.cancel(), undefined) : `${res.status}: ${await serverError(res)}`;
    },
  };
}

export type LinkClient = ReturnType<typeof createLinkClient>;
