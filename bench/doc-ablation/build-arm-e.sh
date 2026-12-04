#!/usr/bin/env bash
# Builds arm E for each task: arm D (AGENTS.md with its second line) plus the pr-ready skill, its AGENTS.md line, and its script.
# The skill and the line are the text that was measured (#352), kept in arm-e/ because they did not clear the prune rule and are not in the repo's agent docs.
# Run after build-arms.sh has built arm D. Never edit arm D.
set -euo pipefail
src=$(git rev-parse --show-toplevel)
here=$(dirname "$0")
export GIT_AUTHOR_NAME=eval GIT_AUTHOR_EMAIL=eval@example.com GIT_COMMITTER_NAME=eval GIT_COMMITTER_EMAIL=eval@example.com
for task in U L; do
  d=/tmp/eval/arms/E-$task
  rm -rf "$d"; mkdir -p "$d"
  git -C "/tmp/eval/arms/D-$task" archive HEAD | tar -x -C "$d"
  cat "$here/arm-e/AGENTS-line.txt" >> "$d/AGENTS.md"
  mkdir -p "$d/.cursor/skills/pr-ready"
  cp "$here/arm-e/pr-ready-SKILL.txt" "$d/.cursor/skills/pr-ready/SKILL.md"
  cp "$src/scripts/pr-ready.ts" "$d/scripts/pr-ready.ts"
  cp "$src/test/pr-ready.test.ts" "$d/test/pr-ready.test.ts"
  (cd "$d" && git init -q -b main && git add -A && git commit -q -m "initial")
  echo "E-$task: $(wc -l < "$d/AGENTS.md") AGENTS.md lines, $(cd "$d" && git ls-files | wc -l) files"
done
