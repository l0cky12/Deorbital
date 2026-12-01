import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";

export const MAX_ABOUT_ME = 5_000;

/** The owner's own words about themselves, sent to every bot ahead of its instructions. */
export function createAboutMe(db: DatabaseSync) {
  return {
    /** Empty text means nothing was written. */
    get(owner: OwnerId): string {
      const row = db.prepare("SELECT text FROM about_me WHERE owner_id = ?").get(owner) as { text: string } | undefined;
      return row?.text ?? "";
    },

    /** Replace the text. Blank text clears it. Callers check the length with `MAX_ABOUT_ME`. */
    set(owner: OwnerId, text: string): void {
      if (text.trim() === "") {
        db.prepare("DELETE FROM about_me WHERE owner_id = ?").run(owner);
        return;
      }
      db.prepare("INSERT INTO about_me (owner_id, text) VALUES (?, ?) ON CONFLICT (owner_id) DO UPDATE SET text = excluded.text").run(
        owner,
        text,
      );
    },
  };
}

export type AboutMe = ReturnType<typeof createAboutMe>;
