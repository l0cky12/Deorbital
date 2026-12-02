import type { BotId } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import { InvalidWatch, type Watch, type WatchId, type Watches } from "../watches/watches.ts";
import { HttpError } from "./http.ts";

export type WatchesDeps = { watches: Pick<Watches, "list" | "create" | "setEnabled" | "remove"> };

/** Run a watches call, turning "you sent something wrong" into a 400 and leaving real bugs alone. */
async function asRequest<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof InvalidWatch) throw new HttpError(400, err.message);
    throw err;
  }
}

/** The calls behind the watches section of the settings page. Each only touches the given owner's records. */
export function createWatchesApi({ watches }: WatchesDeps) {
  return {
    list: (owner: OwnerId, botId: BotId): { watches: Watch[] } => ({ watches: watches.list(owner, botId) }),

    /** Reads the page once before it saves the watch, so it answers after that request. */
    create(owner: OwnerId, botId: BotId, body: unknown): Promise<Watch> {
      if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
      const { url, intervalMinutes, mustContain, prompt } = body;
      if (typeof url !== "string" || typeof prompt !== "string") throw new HttpError(400, "url and prompt must be text");
      if (typeof intervalMinutes !== "number") throw new HttpError(400, "intervalMinutes must be a number");
      if (mustContain !== undefined && mustContain !== null && typeof mustContain !== "string") throw new HttpError(400, "mustContain must be text");
      return asRequest(() => watches.create(owner, { botId, url, intervalMinutes, prompt, mustContain }));
    },

    setEnabled(owner: OwnerId, id: WatchId, body: unknown): Watch {
      if (!isRecord(body) || typeof body.enabled !== "boolean") throw new HttpError(400, "send {\"enabled\": true} or {\"enabled\": false}");
      const watch = watches.setEnabled(owner, id, body.enabled);
      if (!watch) throw new HttpError(404, "no such watch");
      return watch;
    },

    remove(owner: OwnerId, id: WatchId): { removed: WatchId } {
      if (!watches.remove(owner, id)) throw new HttpError(404, "no such watch");
      return { removed: id };
    },
  };
}

export type WatchesApi = ReturnType<typeof createWatchesApi>;
