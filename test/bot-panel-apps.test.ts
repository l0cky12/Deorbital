import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");

function panel(): string {
  const start = PAGE.indexOf('<aside id="bot-panel"');
  assert.ok(start > 0, "the page has the bot panel");
  return PAGE.slice(start, PAGE.indexOf("</aside>", start));
}

/** The Apps row's opening tag and its text, found the way a reader finds it: a control in the panel named Apps. */
function appsRow(): { tag: string; text: string } {
  const match = panel().match(/<button\b([^>]*)>(?:<svg\b(?:(?!<\/?button)[\s\S])*?<\/svg>)?\s*<span[^>]*>\s*Apps\s*<\/span>([\s\S]*?)<\/button>/);
  assert.ok(match, "the bot panel has an Apps row");
  return { tag: match[1], text: match[2].replace(/<span class="soon"[^>]*>[^<]*<\/span>/, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() };
}

test("the bot panel has an Apps row that is greyed out, and it says in a line why", () => {
  const { tag, text } = appsRow();
  assert.match(tag, /\baria-disabled="true"/, "the row is marked unavailable");
  assert.match(text, /^Not available yet\b/, "its reason leads with the state");
  assert.ok(text.split(/\s+/).length >= 5, "and gives the reason, not only the state");
});

test("the Apps row stores nothing and goes nowhere: no field, no link, no submit, no id for a script to hold", () => {
  const { tag } = appsRow();
  assert.match(tag, /\btype="button"/, "pressing it can never submit the bot form");
  assert.doesNotMatch(tag, /\b(?:id|href|name|onclick)=/, "it has nothing for the page or the bot form to read");
  const row = panel().match(/<button\b[^>]*>(?:<svg\b(?:(?!<\/?button)[\s\S])*?<\/svg>)?\s*<span[^>]*>\s*Apps\s*<\/span>[\s\S]*?<\/button>/)?.[0] ?? "";
  assert.doesNotMatch(row, /<(?:a|input|select|textarea)\b/, "and holds no link or field");
  assert.doesNotMatch(PAGE, /\bapps?\b[^\n]*addEventListener|addEventListener[^\n]*\bapps\b/i, "no script listens on it");
});
