import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import type { SpeechPrefs } from "../speech/prefs.ts";
import { DownloadFailed, SpeechUnsupported, UnknownModel, type ModelView, type SpeechStore } from "../speech/store.ts";
import { NotWav, RunFailed, TimedOut, TooLong, TranscribeBusy, type Transcriber } from "../speech/transcribe.ts";
import { HttpError } from "./http.ts";

/** What Settings > Transcription loads: whether this machine can run speech, the model the mic uses, and every model's row. */
export type SpeechView = { supported: boolean; inUse: string | null; diskBytes: number; models: ModelView[] };

export type SpeechDeps = {
  store: Pick<SpeechStore, "supported" | "list" | "isReady" | "download" | "cancel" | "remove" | "diskBytes">;
  prefs: SpeechPrefs;
  transcriber: Pick<Transcriber, "transcribe">;
};

/** The calls behind Settings > Transcription. Choosing a model needs it downloaded, and deleting the one in use clears the choice. */
export function createSpeechApi({ store, prefs, transcriber }: SpeechDeps) {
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
    /** The words in a recording, written out with the model in use. */
    async transcribe(owner: OwnerId, body: AsyncIterable<Uint8Array>, declaredBytes: number, signal: AbortSignal): Promise<{ text: string }> {
      const id = inUse(owner);
      if (id === null) throw new HttpError(409, "Download a speech model in Settings > Transcription first");
      try {
        return { text: await transcriber.transcribe(id, body, declaredBytes, signal) };
      } catch (err) {
        if (err instanceof NotWav) throw new HttpError(400, err.message);
        if (err instanceof TooLong) throw new HttpError(413, err.message);
        if (err instanceof TranscribeBusy || err instanceof SpeechUnsupported) throw new HttpError(409, err.message);
        if (err instanceof TimedOut) throw new HttpError(504, err.message);
        if (err instanceof DownloadFailed) throw new HttpError(502, err.message);
        if (err instanceof RunFailed) throw new HttpError(500, err.message);
        throw err;
      }
    },
  };
}

export type SpeechApi = ReturnType<typeof createSpeechApi>;
