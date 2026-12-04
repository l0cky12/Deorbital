import { OPENROUTER_BASE_URL } from "./openrouter.ts";
import { isRecord } from "./types.ts";

/**
 * The model that makes a bot's picture. On 2026-12-04 it was the cheapest of OpenRouter's image models that lists a price per
 * image ($0.007; GET /images/models/<id>/endpoints). Models priced per token are left out because their price per image is not
 * listed. To change the model, change this line: nothing else names it.
 */
export const PICTURE_IMAGE_MODEL = "recraft/recraft-v4.1-flash-v2";

/** A generated picture is cropped to 256 px by the page, so a provider answer far past this is not a picture to keep. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** The whole reply: the image as base64 (a third larger) and a little JSON around it. An error reply is far smaller. */
const MAX_REPLY_BYTES = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4096;
const MAX_ERROR_BYTES = 64 * 1024;
const GENERATE_TIMEOUT_MS = 120_000;
const PRICE_TIMEOUT_MS = 5_000;

export type ImageOptions = { baseUrl?: string; fetch?: typeof fetch };
export type GeneratedImage = { mediaType: "image/png" | "image/jpeg" | "image/webp"; bytes: Buffer };

/** OpenRouter answered with an error, or with nothing the page can show. The message is safe to show the person. */
export class ImageFailed extends Error {}

function typeOf(bytes: Buffer): GeneratedImage["mediaType"] | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}

/** The reply as JSON, read up to `limit` bytes. A longer reply is cancelled where it stands, so a runaway one never fills memory. Undefined when it is not JSON. */
async function readJsonLimited(res: Response, limit: number): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) return undefined;
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new ImageFailed("OpenRouter sent a reply that is too large to use. Try again.");
    }
    parts.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    return undefined;
  }
}

function failure(status: number, body: unknown): ImageFailed {
  if (status === 402) return new ImageFailed("OpenRouter says this account has no credit left for a picture.");
  if (status === 401 || status === 403) return new ImageFailed("OpenRouter did not accept the stored key. Check it in Settings.");
  const message = isRecord(body) && isRecord(body.error) && typeof body.error.message === "string" ? body.error.message : "no reason given";
  return new ImageFailed(`OpenRouter answered ${status}: ${message}`);
}

/**
 * One request for one square picture. It is never retried here: a repeat would be paid for again, so a second try is the person's click.
 * Rejects with ImageFailed when OpenRouter refuses or sends nothing usable, and with the network's own error when it cannot be reached.
 */
export async function generateImage(
  { apiKey, prompt, signal, baseUrl = OPENROUTER_BASE_URL, fetch: doFetch = fetch }: ImageOptions & { apiKey: string; prompt: string; signal?: AbortSignal },
): Promise<GeneratedImage> {
  const timeout = AbortSignal.timeout(GENERATE_TIMEOUT_MS);
  const res = await doFetch(`${baseUrl}/images`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: PICTURE_IMAGE_MODEL, prompt, aspect_ratio: "1:1", n: 1 }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const body = await readJsonLimited(res, res.ok ? MAX_REPLY_BYTES : MAX_ERROR_BYTES).catch((err: unknown) => {
    if (res.ok) throw err;
    return undefined;
  });
  if (!res.ok) throw failure(res.status, body);
  const first = isRecord(body) && Array.isArray(body.data) ? body.data[0] : undefined;
  const encoded = isRecord(first) && typeof first.b64_json === "string" ? first.b64_json : "";
  if (encoded === "") throw new ImageFailed("OpenRouter sent no picture. Try again.");
  if (encoded.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3)) throw new ImageFailed("OpenRouter sent a picture that is too large to use. Try again.");
  const bytes = Buffer.from(encoded, "base64");
  const mediaType = typeOf(bytes);
  if (!mediaType) throw new ImageFailed("OpenRouter sent a file that is not a PNG, JPEG or WebP picture. Try again.");
  return { mediaType, bytes };
}

/**
 * What one picture costs in dollars, as OpenRouter lists it for `PICTURE_IMAGE_MODEL`: the lowest plain per-image price across its
 * endpoints. Null when OpenRouter lists none, lists only a price per token or per size tier, or cannot be reached. The listing is
 * public, so no key is sent.
 */
export async function pictureImagePrice({ baseUrl = OPENROUTER_BASE_URL, fetch: doFetch = fetch }: ImageOptions = {}, signal?: AbortSignal): Promise<number | null> {
  try {
    const timeout = AbortSignal.timeout(PRICE_TIMEOUT_MS);
    const res = await doFetch(`${baseUrl}/images/models/${PICTURE_IMAGE_MODEL}/endpoints`, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const body: unknown = await res.json();
    const endpoints = isRecord(body) && Array.isArray(body.endpoints) ? body.endpoints : [];
    const prices = endpoints.flatMap((e): number[] =>
      isRecord(e) && Array.isArray(e.pricing)
        ? e.pricing.flatMap((p): number[] =>
            isRecord(p) && p.billable === "output_image" && p.unit === "image" && p.variant === undefined && typeof p.cost_usd === "number" && p.cost_usd > 0 ? [p.cost_usd] : [],
          )
        : [],
    );
    return prices.length > 0 ? Math.min(...prices) : null;
  } catch {
    return null;
  }
}
