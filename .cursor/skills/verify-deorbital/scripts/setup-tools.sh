#!/usr/bin/env bash
# setup-tools.sh  Install the browser driver (playwright-core) outside the repo, once. Needs network the first time.
# The repo has no runtime dependencies and must stay that way, so the driver never goes in its package.json.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
mkdir -p "$VD_TOOLS"
[ -d "$VD_TOOLS/node_modules/playwright-core" ] || (cd "$VD_TOOLS" && npm install --no-audit --no-fund --prefix . playwright-core@1.65.2)
shell=$(ls -d "$HOME"/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell 2>/dev/null | tail -1 || true)
if [ -z "$shell" ]; then (cd "$VD_TOOLS" && node node_modules/playwright-core/cli.js install chromium-headless-shell); fi
echo "driver ready in $VD_TOOLS"
