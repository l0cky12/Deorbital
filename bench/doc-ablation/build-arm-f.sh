#!/usr/bin/env bash
# Builds arm F for each task: arm C (AGENTS.md first line only, no other text) plus the verify-deorbital skill and its scripts (#353).
# The skill text is the text that was measured, kept in arm-f/ because it did not clear the prune rule and is not in the repo. Its scripts are the repo's.
# Run after build-arms.sh has built arm C. Never edit arm C.
set -euo pipefail
src=$(git rev-parse --show-toplevel)
skill=$(dirname "$0")/arm-f/verify-deorbital-SKILL.txt
export GIT_AUTHOR_NAME=eval GIT_AUTHOR_EMAIL=eval@example.com GIT_COMMITTER_NAME=eval GIT_COMMITTER_EMAIL=eval@example.com
for task in U L; do
  d=/tmp/eval/arms/F-$task
  rm -rf "$d"; mkdir -p "$d"
  git -C "/tmp/eval/arms/C-$task" archive HEAD | tar -x -C "$d"
  mkdir -p "$d/.cursor/skills/verify-deorbital"
  cp -a "$src/.cursor/skills/verify-deorbital/scripts" "$d/.cursor/skills/verify-deorbital/scripts"
  cp "$skill" "$d/.cursor/skills/verify-deorbital/SKILL.md"
  (cd "$d" && git init -q -b main && git add -A && git commit -q -m "initial")
  echo "F-$task: $(wc -l < "$d/AGENTS.md") AGENTS.md lines, $(cd "$d" && git ls-files | wc -l) files, $(diff -rq "/tmp/eval/arms/C-$task" "$d" -x .git | wc -l) paths differ from C"
done
