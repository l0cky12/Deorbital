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

You chat with a bot, and you can give it tasks. Tasks wait in its queue while it is busy or while the machine is off. Bots do not message each other in v1.

The vault holds your provider credentials and injects them for the bot, so a secret never appears in a prompt. You can switch a bot to a different model.

## What v1 includes

**Providers.** OpenRouter (with an API key), Claude CLI, and Codex CLI. The two CLIs run as provider drivers and keep their own safety model.

**Tools.** Browse and search the web, make HTTP and API calls, and read and write files in the bot's own workspace.

**Approvals.** You set a rule for each tool: allow, require approval, or block. By default, a bot needs your approval for any action that reaches the internet or cannot be undone. For other risky actions that no rule covers, the bot asks you live. If nobody answers, the action is denied.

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

## What is not in v1

- Shell access.
- Computer use.
- Screen control.
- Cron. Scheduled runs are planned for v2.
- Messages between bots.

A hosted version of Deorbital is possible later. v1 is self-hosted only.

## Self-host quickstart

Coming with the first code release.
