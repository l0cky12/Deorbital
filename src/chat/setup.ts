import { MAX_INSTRUCTIONS } from "../bots/bots.ts";

/** The answers on the confirmation card, in the order the page shows them. */
export const SETUP_OPTIONS = { save: "Save", edit: "Edit", more: "Keep talking" } as const;
export const SETUP_QUESTION = "Save this as my instructions?";

/** A draft left unanswered this long is out of date. Longer than an ordinary question: the owner may leave and come back. */
export const SETUP_TTL_MS = 24 * 60 * 60_000;

/** The fence a draft is written in. The page never has to find it: the server reads it and holds the text itself. */
const FENCE = /```instructions[ \t]*\r?\n([\s\S]*?)\r?\n```/gi;

/**
 * The part of the prompt that turns a bot's first chat into the interview. It is added only while the bot has no
 * instructions and its setup is pending, and it asks for a draft in a fenced block instead of calling a tool, so it
 * works on every provider, including the CLI ones that ignore the toolbox.
 */
export const SETUP_PROMPT = `You are being set up. Your owner has not written any instructions for you yet, so this chat is a short interview. What it produces are the instructions you will follow from now on. The page has already asked your owner: "What do you want me to get done?" Their first message is the answer.

How to run the interview:
- Ask one question per message. Keep each message short and in plain words.
- Start with the goal: the outcome they want, not the steps. If they describe steps, ask what outcome those steps are for.
- Then ask them to tell you how they do it today, in whatever order it comes. Cover the steps, what to watch for, which tools they use, where the information comes from, how they check the work, and when you should stop and ask them for help. If they skipped one of these, ask about it, one question at a time, and no more than two follow-ups.
- Do not start the task itself yet.

When you know the goal and the plan, say them back:
- Write one or two plain sentences with the goal and the plan.
- Then write the draft instructions in a fenced block that opens with three backticks and the word instructions and closes with three backticks. Write the draft to yourself ("You ..."). Put nothing but the draft in the block, and use that fence nowhere else.
- End by asking if that is right.
- Your owner can correct you in this chat, or use the buttons that appear under it. Only their Save button saves the instructions. Never say they are saved.
- If they correct something, answer with the whole corrected draft in a new block.`;

/** The reply without its instructions block: the card under the chat shows the draft, so the chat does not repeat it. */
export function withoutDraft(reply: string): string {
  return reply.replace(FENCE, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** The last instructions block in a reply, or undefined when there is none, it is empty, or it is longer than instructions can be. */
export function extractDraft(reply: string): string | undefined {
  const found = [...reply.matchAll(FENCE)].at(-1)?.[1]?.trim();
  return found && found.length <= MAX_INSTRUCTIONS ? found : undefined;
}
