import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Where a sign-in made with Deorbital's own Desktop client returns to (#411): a one-shot HTTP listener on `127.0.0.1` only,
 * on a port the system picks. The owner's browser, on this computer, is sent there with `code` and `state`; the listener hands
 * them to `onReturn`, shows a page that says how it ended, and closes. It answers nothing else, checks the Host header against
 * its own address (a page on another site cannot reach it by a rebound name), and closes by itself after `ttlMs`.
 */

/** How a return ended, in words safe to show. `finished` is false for a return that used nothing up, so the real one can still come. */
export type LoopbackOutcome = { ok: boolean; message: string; finished: boolean };

export type Loopback = { redirectUri: string; close(): void };

const PAGE = (title: string, line: string): string =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
  `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#1c1c1e}h1{font-size:1.25rem}@media(prefers-color-scheme:dark){body{background:#1c1c1e;color:#f2f2f7}}</style>` +
  `<h1>${title}</h1><p>${line}</p>`;

const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function createLoopbackListener(opts: { ttlMs?: number } = {}) {
  const { ttlMs = 10 * 60_000 } = opts;
  return {
    /** Starts listening. `onReturn` gets the query of the one request that carries a `code`, `state` or `error`. */
    async listen(onReturn: (query: URLSearchParams) => Promise<LoopbackOutcome>): Promise<Loopback> {
      let timer: NodeJS.Timeout | undefined;
      let closed = false;
      const close = (): void => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        server.close();
        server.closeIdleConnections();
      };
      const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const send = (status: number, body: string): void => {
          res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" }).end(body);
        };
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const own = (server.address() as AddressInfo).port;
        const q = url.searchParams;
        if (req.method !== "GET" || url.pathname !== "/" || req.headers.host !== `127.0.0.1:${own}` || !(q.has("code") || q.has("state") || q.has("error"))) {
          return send(404, PAGE("Not found", "Nothing is here."));
        }
        let outcome: LoopbackOutcome;
        try {
          outcome = await onReturn(q);
        } catch {
          outcome = { ok: false, message: "Deorbital could not finish the sign-in.", finished: true };
        }
        if (outcome.ok) send(200, PAGE("You are signed in", "You can close this tab and go back to Deorbital."));
        else send(400, PAGE("The sign-in did not finish", `${escape(outcome.message)} Go back to Deorbital and try again.`));
        if (outcome.finished) setImmediate(close);
      };
      const server: Server = createServer((req, res) => void handle(req, res));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      timer = setTimeout(close, ttlMs);
      timer.unref();
      server.unref(); // a waiting listener never keeps the program alive
      return { redirectUri: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, close };
    },
  };
}

export type LoopbackListener = ReturnType<typeof createLoopbackListener>;
