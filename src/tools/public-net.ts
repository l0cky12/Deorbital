import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { pipeline } from "node:stream";
import zlib from "node:zlib";

/**
 * The network edge for tools that call servers the bot names. One exchange, no redirects, and every guard
 * that must hold on the wire: public addresses only, a byte cap on the decompressed answer, and a time cap.
 *
 * Invariants, checked on random addresses and names in test/network-guard-model.test.ts:
 *
 * 1. No request goes to a private, loopback, link-local, metadata or otherwise unroutable address (IPv4, IPv6,
 *    IPv4-mapped IPv6, and the integer, hex and short spellings of an IPv4 address) unless `allowPrivate` is set,
 *    which `DEORBITAL_ALLOW_PRIVATE_NETWORKS=1` does. `isNonPublicAddress` is the only list: `web.ts` uses it too.
 * 2. A name that resolves to any such address is refused. The address that is checked is the address that is
 *    connected to: one lookup per request, and the check runs inside it.
 * 3. A redirect is never followed to a private address. `exchange` and the HTTP tool follow none, and the web tool
 *    follows one only within the host the person approved, where each hop is checked again.
 */

const NON_PUBLIC = new net.BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NON_PUBLIC.addSubnet(addr, bits, "ipv4");
}
// 64:ff9b:1::/48 is the local-use translation prefix (RFC 8215): a local translator can turn it into a private IPv4 address.
// fec0::/10 is the deprecated site-local range (RFC 3879), which some networks still route.
for (const [addr, bits] of [["::", 128], ["::1", 128], ["64:ff9b:1::", 48], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]] as const) {
  NON_PUBLIC.addSubnet(addr, bits, "ipv6");
}

/** True for a private, loopback, link-local, metadata or otherwise unroutable address. `BlockList` judges an IPv4-mapped IPv6 address by the IPv4 address inside it. */
export function isNonPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  return family !== 0 && NON_PUBLIC.check(address, family === 4 ? "ipv4" : "ipv6");
}

const blocked = () => Object.assign(new Error("address is not public"), { code: "EBLOCKED" });

/** True when `e` is the refusal `exchange` throws for a non-public address. */
export const isBlockedAddress = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === "EBLOCKED";

export type Exchange = {
  method: string;
  /** Lowercase names. These go on top of the defaults, so a caller's `user-agent` wins. */
  headers: Record<string, string>;
  /** Sent with a matching `content-length`. Leave undefined to send no body. */
  body?: Buffer;
  allowPrivate: boolean;
  maxBytes: number;
  timeoutMs: number;
  /** Ends the request early, on top of `timeoutMs`. */
  signal?: AbortSignal;
  /**
   * Called with each chunk as it arrives. Returning true ends the read there, for a reply that streams and stays
   * open after the part the caller wants.
   */
  stopWhen?: (chunk: Buffer) => boolean;
};

export type Received = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** The answer was longer than `maxBytes` and the rest was dropped. */
  truncated: boolean;
};

/**
 * One request. The address check runs inside the connect-time lookup, so the address we check is the address
 * we connect to and DNS cannot swap in a private one afterwards. IP literals skip the lookup, so they are
 * checked up front. Bodies are decompressed under the byte cap, which also bounds a compression bomb.
 * Throws `EBLOCKED` for a non-public address, and the abort error when the time runs out.
 */
export function exchange(url: URL, o: Exchange): Promise<Received> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!o.allowPrivate && net.isIP(host) && isNonPublicAddress(host)) return Promise.reject(blocked());

  const lookup: net.LookupFunction = (hostname, options, cb) => {
    dns.lookup(hostname, options, (err, address, family) => {
      const list = Array.isArray(address) ? address.map((a) => a.address) : [address];
      if (!err && !o.allowPrivate && list.some(isNonPublicAddress)) return cb(blocked(), "", 4);
      cb(err, address as string, family as number);
    });
  };

  const headers: Record<string, string> = {
    "user-agent": "Deorbital/1",
    accept: "*/*",
    ...o.headers,
    "accept-encoding": "gzip, deflate, br",
  };
  if (o.body !== undefined) headers["content-length"] = String(o.body.length);

  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      url,
      { method: o.method, agent: false, lookup, signal: o.signal ? AbortSignal.any([AbortSignal.timeout(o.timeoutMs), o.signal]) : AbortSignal.timeout(o.timeoutMs), headers },
      (res) => {
        const encoding = res.headers["content-encoding"];
        const body =
          encoding === "gzip" ? pipeline(res, zlib.createGunzip(), () => {})
          : encoding === "deflate" ? pipeline(res, zlib.createInflate(), () => {})
          : encoding === "br" ? pipeline(res, zlib.createBrotliDecompress(), () => {})
          : res;
        readCapped(body, o.maxBytes, o.stopWhen).then(
          ({ buffer, truncated }) =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: buffer, truncated }),
          reject,
        );
      },
    );
    req.on("error", reject);
    req.end(o.body);
  });
}

async function readCapped(stream: AsyncIterable<Buffer>, max: number, stopWhen?: (chunk: Buffer) => boolean): Promise<{ buffer: Buffer; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (size + chunk.length > max) {
      chunks.push(chunk.subarray(0, max - size));
      return { buffer: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(chunk);
    size += chunk.length;
    if (stopWhen?.(chunk)) break;
  }
  return { buffer: Buffer.concat(chunks), truncated: false };
}
