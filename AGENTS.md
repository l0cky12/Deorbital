# AGENTS.md

Deorbital is a self-hosted bot app: a Node server in `src/` and a laptop client for Linux X11 and Windows in `client/`.

Node `>=22.18` is required (`engines` in `package.json`). CI runs Node 22. From the repo root, run these in order:

1. `npm ci` installs the dev tools.
2. `npm run typecheck` runs `tsc`.
3. `npm test` runs the server tests.
4. `npm run test:client` runs the client tests for the platform it is on. On Linux they run on a throwaway Xvfb display and need `Xvfb`, `xev`, `xdotool` and ImageMagick on `PATH` (apt packages `xvfb x11-utils xdotool imagemagick`). On Windows they drive the real desktop, so leave the mouse and keyboard alone while they run, and run them as a normal user, not as an administrator. CI runs the Linux ones only.

To see a change working in the real app, use `.cursor/skills/verify-deorbital`. It starts a throwaway instance (empty data dir, fake OpenRouter, no real key), signs in, and drives the pages in a headless browser. Read its `SKILL.md` first.

Every PR body starts with `Fixes #N` for the issue it finishes, or `No issue`. Use the headings in `.github/pull_request_template.md`.
