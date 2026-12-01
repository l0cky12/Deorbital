import type { DatabaseSync } from "node:sqlite";
import { askQuestion, cancelQuestion, getQuestion } from "../approvals/questions.ts";
import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import { sleep } from "./sleep.ts";

export const ASK_USER = "ask_user";

const MAX_QUESTION_CHARS = 500;
const MAX_OPTION_CHARS = 100;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;

export type AskUserOptions = {
  ownerId: OwnerId;
  botId: string;
  /** How long a question waits for a person before the call gives up. */
  ttlMs?: number;
  pollMs: number;
  /** Aborts the wait. The question is then cancelled so a late answer cannot apply to nobody. */
  signal?: AbortSignal;
};

const invalid = (message: string) => ({ ok: false as const, reason: "invalid_input", message });

/**
 * The `ask_user` tool: the bot stops, asks its owner a question with a few options, and continues with the
 * option they pick. It asks instead of guessing. The call holds until the answer, the deadline, or an abort.
 */
export function createAskUser(db: DatabaseSync, { ownerId, botId, ttlMs, pollMs, signal }: AskUserOptions) {
  return {
    risk: "local" as const,
    prepare(raw: unknown) {
      if (!isRecord(raw)) return invalid("expected an object with a question and options");
      const { question, options } = raw;
      if (typeof question !== "string" || question.trim() === "" || question.length > MAX_QUESTION_CHARS) {
        return invalid(`question must be 1 to ${MAX_QUESTION_CHARS} characters`);
      }
      if (
        !Array.isArray(options) ||
        options.length < MIN_OPTIONS ||
        options.length > MAX_OPTIONS ||
        !options.every((o) => typeof o === "string" && o.trim() !== "" && o.length <= MAX_OPTION_CHARS) ||
        new Set(options).size !== options.length
      ) {
        return invalid(`options must be ${MIN_OPTIONS} to ${MAX_OPTIONS} different texts of 1 to ${MAX_OPTION_CHARS} characters`);
      }
      const text = question.trim();
      return {
        ok: true as const,
        summary: `asks you: ${text}`,
        async run() {
          const id = askQuestion(db, { ownerId, botId, question: text, options: options as string[], ttlMs });
          try {
            for (;;) {
              const current = getQuestion(db, { ownerId, id })!;
              if (current.status === "answered") return { ok: true, answer: current.answer };
              if (current.status !== "pending") {
                return { ok: false, reason: "timed_out", message: "nobody answered in time. Decide with what you know, or say you could not ask." };
              }
              await sleep(pollMs, signal);
            }
          } catch (err) {
            if (!signal?.aborted) throw err;
            cancelQuestion(db, { ownerId, id });
            return { ok: false, reason: "cancelled", message: "the conversation ended before anyone answered" };
          }
        },
      };
    },
  };
}
