import type { DatabaseSync } from "node:sqlite";
import { recordAction } from "../activity/log.ts";
import { MemoryError, type Memories, type Memory } from "../memory/memory.ts";
import type { Approval } from "./approvals.ts";

/** Why the owner said no, at most this long. A lesson is one short note. */
export const MAX_REASON_CHARS = 500;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * The note a denial leaves: which tool was refused and the owner's reason, in plain words the bot reads later as a background fact.
 * The request's summary is left out. The bot wrote it, from whatever was in its context, and a note reaches later chats without the untrusted label.
 */
export const lessonText = (a: Pick<Approval, "tool">, reason: string): string => `Lesson: my owner denied a request to use ${a.tool}. Their reason: ${oneLine(reason)}`;

/**
 * Saves the reason an owner gave for denying `approval` as a memory note of kind lesson, and logs that to the bot's activity.
 * A lesson is only text for later chats. It never touches a tool rule, a risk level or an approval, so no reason can loosen any of them.
 * A bot whose memory is full cannot take a lesson. That is reported, not thrown, because the denial has already been recorded.
 */
export function saveLesson(db: DatabaseSync, memories: Pick<Memories, "add">, approval: Approval, reason: string): { saved: Memory } | { failed: string } {
  let saved: Memory;
  try {
    saved = memories.add(approval.ownerId, approval.botId, lessonText(approval, reason), "lesson");
  } catch (err) {
    if (err instanceof MemoryError) return { failed: err.message };
    throw err;
  }
  recordAction(db, {
    ownerId: approval.ownerId,
    botId: approval.botId,
    action: "lesson",
    detail: { summary: `Saved a lesson after you denied "${clip(oneLine(approval.summary), 80)}": ${clip(oneLine(reason), 120)}`, approvalId: approval.id, memoryId: saved.id },
  });
  return { saved };
}
