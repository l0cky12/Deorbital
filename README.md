# Deorbital

Deorbital is a self-hosted, open-source, web-first personal agent app. You run it on your own machine and open it in a browser. There you create bots that chat with you and keep working while you are away.

## Status

Deorbital has no code yet. The plan for version 1 is in the [roadmap issue](https://github.com/l0cky12/Deorbital/issues/2). This README describes what v1 will do, not what exists today.

## How a bot works

A bot is a persistent agent. Each bot has:

- A name.
- Instructions.
- A provider and a model, picked from a central provider vault.
- A list of tools it may use.
- Its own workspace folder.
- A task queue.

You chat with a bot, and you can give it tasks. Tasks wait in its queue while it is busy or while the machine is off. A bot with the "Hand tasks to other bots" tool can give a small task to another of your bots (see Handoffs below).

The vault holds your provider credentials and injects them for the bot, so a secret never appears in a prompt. You can switch a bot to a different model.

## What v1 includes

**Providers.** OpenRouter (with an API key), Claude CLI, and Codex CLI. The two CLIs run as provider drivers and keep their own safety model.

**Tools.** Browse and search the web, make HTTP and API calls, and read and write files in the bot's own workspace.

**Memory.** Give a bot the Memory tool and it can save short notes (at most 500 characters each, 20,000 per bot) and look them up in later chats. Nothing is loaded into a chat until the bot asks. Settings lists every note so you can edit or forget it, and a checkbox on the Chat page turns memory off for one conversation.

**Untrusted content.** What the web, search and HTTP tools return, and what MCP servers return, reaches the model marked as untrusted content, with a notice to treat it as data and not as instructions.

**Approvals.** You set a rule for each tool: allow, require approval, or block. By default, a bot needs your approval for any action that reaches the internet or cannot be undone. For other risky actions that no rule covers, the bot asks you live. If nobody answers, the action is denied.

**Questions and notifications.** Give a bot the "Ask me questions" tool and it can stop mid-run, ask you a question with a few options, and continue with the one you pick. Answer from the chat page. A question only takes an answer while the bot is still waiting. The bell on the chat page lists what needs you (approvals, questions) and recently finished jobs, and the browser tab title shows the count, like "(2) Deorbital". Question asking works with OpenRouter bots. The CLI providers run their own tools.

**Handoffs.** Give a bot the "Hand tasks to other bots" tool and it can pass one small task to another of your bots and read back a short summary. The bot that asked stays the owner of the task. The helper starts clean: it gets its own instructions and the task, not your chat, and only its summary (at most 2,000 characters) goes back. A helper cannot hand the task on and cannot create schedules. A busy helper finishes its current job first. Every tool call the helper makes waits for your approval, and its cost counts against its own daily cap. The task shows up as a job in the helper's queue. Handoffs work with OpenRouter bots, because the CLI providers run their own tools.

**Activity log.** Each bot has a log in the web app of every action it took and every approval decision.

**Coding jobs.** When a bot runs through the Claude or Codex driver, each job gets its own branch, and the bot can push only to that branch. One button opens a pull request. Every job ends with a report that has fixed sections, including one for what the bot could not check.

**Reliability.** Jobs and approvals are saved to disk and survive restarts. Failures send an alert.

**Users.** Every record has an owner, so the design supports several users. v1 ships for one.

**Stack.** TypeScript end to end, in one repository, with a web app, an API server, and a SQLite database.

v1 is done when you can do all of this from a browser: create a bot, give it providers, chat with it, give it a task, watch it work, approve what is risky, and see what it did.

## Isolation and backups (v2)

**Isolation.** A git worktree keeps branches apart, but a command run in one still sees your whole machine. A coding job can run its commands through an isolation backend instead:

- `worktree` (default): on the host, in the job's worktree. Same as v1.
- `container`: in a disposable sandbox that sees only the job's worktree. It uses the first of Podman, Docker or bubblewrap found on PATH, or the one you pin. Podman and Docker run an image (default `node:22-bookworm-slim`). Bubblewrap needs no image and shows your host's `/usr` read-only.

The sandbox gets a fixed environment, a read-only root, and a read-only `.git` in the worktree. Git, `gh` and the push guard stay on the host, so `git` does not work inside the sandbox. The network is not restricted.

**Backups.** The server takes a consistent snapshot of `app.db` into `<data dir>/backups` at start if the last one is older than the interval, then on every interval. Set `DEORBITAL_BACKUP_HOURS` (default 24, `0` turns it off) and `DEORBITAL_BACKUP_KEEP` (default 7). To restore, call `restoreBackup(file, newPath)` from `src/db/backup.ts`. It checks the copy and refuses to overwrite an existing file.

Backups hold the database only. Copy `vault.key` and your workspaces yourself. The key is left out on purpose, because a key stored beside the data it protects protects nothing.

## Wake on webhook (v3)

An outside system can start a bot with a signed HTTP call. It is off until you set `DEORBITAL_WAKE_SECRET` to a secret of at least 32 characters. Without it every call is refused with 503.

```
POST /api/bots/<bot id>/wake
x-deorbital-timestamp: <whole seconds since 1970>
x-deorbital-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<request path>.<raw body>" under the secret>

{"message": "what the bot should do"}
```

The server answers `202` with `{"conversationId": "..."}` and runs the bot in the background. Read the result from the conversation.

- Every call must be signed. An unsigned, wrongly signed or misdirected call gets `401` and starts nothing. A timestamp more than five minutes off, or a signature seen before, also gets `401`.
- The path is part of what is signed, so a call signed for one bot cannot be replayed against another.
- Nobody is at the keyboard for a woken run, so every tool call in it waits for your approval, even for a tool whose rule is `allow`. A rule of `block` still blocks. A request nobody answers in time is denied.
- The Claude and Codex drivers run their own tools under their own safety model, so this approval step does not reach them.
- Behind a proxy or on another host name, add that name to `DEORBITAL_ALLOWED_HOSTS`.

## Export and import (v3)

Settings has a **Your data** card. **Download JSON** saves your providers (name and type only), bots, tool rules, fallback model and conversations. **Download Markdown** saves the same data to read. Import takes the JSON file.

Provider API keys and the vault key are never exported. The file names a provider but cannot hold its key, so on a new install add each OpenRouter provider in Settings with the same name, then import. Importing only adds what is missing and leaves what is already there as it is, so it is safe to run twice. Bots are matched by name, and a conversation keeps its id.

The file is versioned (`"version": 1`). A newer kind of data is added as a new optional section or field without a new version. An older Deorbital ignores sections it does not know and lists them after the import, and refuses a file with a newer version.

## Skills (v3)

A skill is a reusable set of instructions a bot can load when a task calls for it. Skills live in one shared folder, `<data dir>/skills`, one folder per skill:

```
skills/
  release-notes/
    SKILL.md
```

`SKILL.md` starts with a header, then the instructions:

```
---
name: release-notes
description: Write release notes from a list of merged pull requests.
---
Group the changes by area. Lead each item with what a user can now do...
```

The `name` must match the folder name (lowercase letters, digits and hyphens, up to 64). The `description` is required, at most 500 characters. A folder that does not follow these rules, a symlink, or a `SKILL.md` over 64 KB is skipped. Changes on disk apply on the next message, with no restart.

**Load on demand.** A bot sees only the name and description of each skill it has enabled. When it decides a skill fits, it calls the `use_skill` tool and gets the instructions. Nothing else from the skill is in its prompt. Skills reach bots the way tools do, so they work with OpenRouter bots. The Claude and Codex CLI drivers ignore them.

**Per bot.** The folder is shared, and each bot has its own on and off switches in its settings. A new bot has none on.

**Review every skill before you install it.** A skill is instructions your bot will follow, and a bot with tools can act on them: a skill can tell it to fetch pages, call APIs or write files. Deorbital does not check what a skill says. Read the whole `SKILL.md` yourself before you put it in the folder, and do not install skills from a source you have not reviewed. Calls a skill leads a bot to make still go through your tool rules and approvals.

## MCP servers (v3.1)

A bot can use the tools of local MCP (Model Context Protocol) servers. Only servers that run on this machine over stdio are supported. Remote servers and OAuth are not.

List the servers in `<data dir>/mcp.json`:

```json
{ "servers": [{ "name": "notes", "command": "node", "args": ["/path/to/server.js"] }] }
```

`name` is 1 to 24 lowercase letters, digits or hyphens. Deorbital starts each server when it starts and stops it on exit. A server that fails to start is logged and skipped. Tools are listed once at start, so restart to pick up changes. Each tool reaches the model as `mcp_<server>_<tool>`.

**Granting.** Give a bot the `mcp` tool and it is offered every connected server's tools. Without it, it sees none.

**Approvals.** MCP calls are treated as irreversible, because Deorbital cannot see what a server does. With no rule, each call waits for you and shows the server, the tool and the arguments. The rule for all MCP tools is the one you set for `mcp`, and a `block` rule stops every call. Woken runs ask even when the rule is `allow`, as for other tools. A bot running as another bot's helper (see Handoffs) is not offered MCP tools.

**What a server gets.** Only `PATH`, `HOME`, `LANG`, `TMPDIR` and `SYSTEMROOT` from Deorbital's environment, no Deorbital keys or tokens, and the config has no `env` field. Review a server before you add it, since it runs as you. Everything a server returns reaches the model marked as untrusted content. Like the other tool loop features, MCP works with OpenRouter bots; the Claude and Codex CLI drivers ignore it.

## Chat search (v3)

The search box in the chat header (press Ctrl+K or Cmd+K) searches the text of every chat, across all bots. Every word you type must appear, and the last word matches as a prefix. Picking a result opens that chat and highlights the matching message. The index is a SQLite FTS5 table kept current by triggers, and `GET /api/search?q=...` serves it. If it ever looks wrong, run `npm run reindex` (same `DEORBITAL_DATA_DIR` as the server) to rebuild it from the stored messages.

## Usage and spend caps (v3)

Every answered message records the tokens and cost its provider reported. OpenRouter and the Claude CLI report both. The Codex CLI reports neither, so its runs show as runs with no cost. The **Usage** page (`/usage`) lists each bot's spend today and over the last 7 days, in US dollars. Days start at midnight in the computer's time zone.

Each bot can have a daily cap, set on that page. Once today's reported cost reaches the cap, the bot stops answering (the chat returns HTTP 402) and leaves one alert for the day. It runs again tomorrow, or when you raise or remove the cap. A run that starts under the cap can finish over it, because its cost is only known afterwards.

## Chat attachments (v3)

Use the **+** button in the chat to attach files to a message. Each file is saved in the bot's workspace under `attachments/<id>/`, without the execute bit, and is never run. The message tells the bot the path, so its file tools can read it, and the transcript lists the files. Defaults: up to 5 files of 5 MB each, limited to common document, data, image and source extensions (no shell scripts or programs). Set `DEORBITAL_ATTACHMENT_MAX_FILES`, `DEORBITAL_ATTACHMENT_MAX_MB` and `DEORBITAL_ATTACHMENT_TYPES` (comma-separated extensions, replacing the default list) to change them. Files stay on disk when a message or chat is deleted.

## What is not in v1

- Shell access.
- Computer use.
- Screen control.
- Cron. Scheduled runs are planned for v2.
- Messages between bots.

A hosted version of Deorbital is possible later. v1 is self-hosted only.

## Self-host quickstart

Coming with the first code release.
