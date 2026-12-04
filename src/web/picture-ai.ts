import type { OwnerId } from "../db/owner.ts";
import { generateImage, ImageFailed, PICTURE_IMAGE_MODEL, pictureImagePrice, type ImageOptions } from "../providers/openrouter-image.ts";
import { withoutSecret } from "../providers/providers.ts";
import { isRecord } from "../providers/types.ts";
import type { ProviderId, Vault } from "../vault/vault.ts";
import { HttpError } from "./http.ts";

/** Whether the owner can make a picture, and if so with which model and, when OpenRouter lists it, what one picture costs in dollars. */
export type PictureAiView = { available: false } | { available: true; model: string; costUsd: number | null };
/** A generated picture for the page to preview, crop and shrink. The server does not keep it. */
export type GeneratedPictureView = { mediaType: string; data: string };

export const MAX_PICTURE_PROMPT = 500;
const PRICE_KEPT_MS = 60 * 60 * 1000;

export type PictureAiDeps = {
  vault: Pick<Vault, "list" | "keys" | "states" | "useSecret">;
  /** Where OpenRouter is reached. A test points it at a stub. */
  openRouter?: ImageOptions;
};

/**
 * Making a picture for a bot with OpenRouter, for the owner's own key. The key comes from the provider the owner added for chat: their default
 * provider when that is OpenRouter and has a key, else their oldest OpenRouter provider that has one. With none, nothing is offered and nothing
 * is called. One owner makes one picture at a time and each request is one provider call, so a double click or a second tab cannot spend twice.
 */
export function createPictureAiApi({ vault, openRouter }: PictureAiDeps) {
  const running = new Set<OwnerId>();
  let price: { at: number; usd: number } | undefined;

  function providerFor(owner: OwnerId): ProviderId | undefined {
    const keys = vault.keys(owner);
    const usable = vault.list(owner).filter((p) => p.kind === "openrouter" && keys.has(p.id));
    const states = vault.states(owner);
    return (usable.find((p) => states.get(p.id)?.isDefault) ?? usable[0])?.id;
  }

  async function costOf(signal?: AbortSignal): Promise<number | null> {
    if (price && Date.now() - price.at < PRICE_KEPT_MS) return price.usd;
    const usd = await pictureImagePrice(openRouter, signal);
    if (usd !== null) price = { at: Date.now(), usd };
    return usd;
  }

  return {
    async status(owner: OwnerId, signal?: AbortSignal): Promise<PictureAiView> {
      if (!providerFor(owner)) return { available: false };
      return { available: true, model: PICTURE_IMAGE_MODEL, costUsd: await costOf(signal) };
    },

    async generate(owner: OwnerId, body: unknown, signal?: AbortSignal): Promise<GeneratedPictureView> {
      const prompt = isRecord(body) && typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (prompt === "") throw new HttpError(400, "Describe the picture first.");
      if (prompt.length > MAX_PICTURE_PROMPT) throw new HttpError(400, `Describe the picture in at most ${MAX_PICTURE_PROMPT} characters.`);
      const id = providerFor(owner);
      if (!id) throw new HttpError(409, "Add an OpenRouter key in Settings to make a picture with AI.");
      if (running.has(owner)) throw new HttpError(409, "A picture is already being made. Wait for it to finish.");
      running.add(owner);
      try {
        const image = await vault.useSecret(owner, id, (apiKey) =>
          generateImage({ ...openRouter, apiKey, prompt, signal }).catch((err: unknown) => {
            throw withoutSecret(err, apiKey);
          }),
        );
        return { mediaType: image.mediaType, data: image.bytes.toString("base64") };
      } catch (err) {
        if (signal?.aborted) throw new HttpError(499, "the request was cancelled");
        if (err instanceof ImageFailed) throw new HttpError(502, err.message);
        throw new HttpError(502, `Could not make a picture: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        running.delete(owner);
      }
    },
  };
}
export type PictureAiApi = ReturnType<typeof createPictureAiApi>;
