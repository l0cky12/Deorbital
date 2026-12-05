import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";

/** The owner's speech-to-text choices: for now, the model the mic uses. */
export function createSpeechPrefs(db: DatabaseSync) {
  return {
    modelId(owner: OwnerId): string | null {
      const row = db.prepare("SELECT model_id FROM speech_prefs WHERE owner_id = ?").get(owner) as { model_id: string } | undefined;
      return row?.model_id ?? null;
    },
    setModel(owner: OwnerId, id: string | null): void {
      if (id === null) db.prepare("DELETE FROM speech_prefs WHERE owner_id = ?").run(owner);
      else db.prepare("INSERT INTO speech_prefs (owner_id, model_id) VALUES (?, ?) ON CONFLICT (owner_id) DO UPDATE SET model_id = excluded.model_id").run(owner, id);
    },
  };
}

export type SpeechPrefs = ReturnType<typeof createSpeechPrefs>;
