import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import type { SpeechPrefs } from "../speech/prefs.ts";
import { SpeechUnsupported, UnknownModel, type ModelView, type SpeechStore } from "../speech/store.ts";
import { HttpError } from "./http.ts";

/** What Settings > Transcription loads: whether this machine can run speech, the model the mic uses, and every model's row. */
export type SpeechView = { supported: boolean; inUse: string | null; diskBytes: number; models: ModelView[] };

export type SpeechDeps = {
  store: Pick<SpeechStore, "supported" | "list" | "isReady" | "download" | "cancel" | "remove" | "diskBytes">;
  prefs: SpeechPrefs;
};

/** The calls behind Settings > Transcription. Choosing a model needs it downloaded, and deleting the one in use clears the choice. */
export function createSpeechApi({ store, prefs }: SpeechDeps) {
  const inUse = (owner: OwnerId): string | null => {
    const id = prefs.modelId(owner);
    return id !== null && store.isReady(id) ? id : null;
  };
  const guard = <T>(work: () => T): T => {
    try {
      return work();
    } catch (err) {
      if (err instanceof UnknownModel) throw new HttpError(404, err.message);
      if (err instanceof SpeechUnsupported) throw new HttpError(409, err.message);
      throw err;
    }
  };
  const view = (owner: OwnerId): SpeechView => ({ supported: store.supported, inUse: inUse(owner), diskBytes: store.diskBytes(), models: store.list() });

  return {
    view,
    download: (owner: OwnerId, id: string): SpeechView => (guard(() => store.download(id)), view(owner)),
    cancel: (owner: OwnerId, id: string): SpeechView => (guard(() => store.cancel(id)), view(owner)),
    remove(owner: OwnerId, id: string): SpeechView {
      guard(() => store.remove(id));
      if (prefs.modelId(owner) === id) prefs.setModel(owner, null);
      return view(owner);
    },
    use(owner: OwnerId, body: unknown): SpeechView {
      if (!isRecord(body) || typeof body.id !== "string") throw new HttpError(400, "id must be a model id");
      const id = body.id;
      if (!store.list().some((m) => m.id === id)) throw new HttpError(404, `no speech model "${id}"`);
      if (!store.isReady(id)) throw new HttpError(409, "download that model first");
      prefs.setModel(owner, id);
      return view(owner);
    },
  };
}

export type SpeechApi = ReturnType<typeof createSpeechApi>;
