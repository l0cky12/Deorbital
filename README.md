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

## What is not in v1

- Shell access.
- Computer use.
- Screen control.
- Cron. Scheduled runs are planned for v2.
- Messages between bots.

A hosted version of Deorbital is possible later. v1 is self-hosted only.

## Self-host quickstart

Coming with the first code release.
