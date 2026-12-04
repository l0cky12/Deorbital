#!/usr/bin/env bash
# Builds one single-commit repo per task and arm. The arms of a task differ only in the text under test.
# Arm D is arm C plus the second AGENTS.md line (#351).
set -euo pipefail
cd /tmp/eval
export GIT_AUTHOR_NAME=eval GIT_AUTHOR_EMAIL=eval@example.com GIT_COMMITTER_NAME=eval GIT_COMMITTER_EMAIL=eval@example.com
ROOT_LINE='Before you call a change done, run `npm run typecheck` and `npm test`. The lints in `test/` carry the design and docs rules.'
NEW_LINE='End every reply with a numbered list of one to five next-step questions that I can answer with yes, no or a few words. Leave the list out when nothing is waiting on me.'
for task in U L; do
  base=/tmp/eval/base-$task
  for arm in A B C D; do
    d=/tmp/eval/arms/$arm-$task
    rm -rf "$d"; mkdir -p "$d"
    git -C "$base" archive HEAD | tar -x -C "$d"
    if [ "$arm" != A ]; then
      printf '%s\n' "$ROOT_LINE" > "$d/AGENTS.md"
      if [ "$arm" = D ]; then printf '%s\n' "$NEW_LINE" >> "$d/AGENTS.md"; fi
      rm -rf "$d/.cursor"
      find "$d/bench" -name README.md -delete
      domain_docs=()
      if [ "$task" = U ]; then domain_docs=(DESIGN.md PRODUCT.md); else domain_docs=(docs/job-states.md); fi
      keep=()
      if [ "$arm" = B ]; then keep=("${domain_docs[@]}"); fi
      mkdir -p /tmp/eval/keep.$$
      for f in "${keep[@]}"; do mkdir -p "/tmp/eval/keep.$$/$(dirname "$f")"; cp "$d/$f" "/tmp/eval/keep.$$/$f"; done
      rm -f "$d/DESIGN.md" "$d/PRODUCT.md"; find "$d/docs" -name '*.md' -delete
      if [ "${#keep[@]}" -gt 0 ]; then cp -a /tmp/eval/keep.$$/. "$d/"; fi
      rm -rf /tmp/eval/keep.$$
    fi
    (cd "$d" && git init -q -b main && git add -A && git commit -q -m "initial" )
    echo "$arm-$task tree $(git -C "$d" rev-parse HEAD^{tree} | cut -c1-8) text: $(cd "$d" && git ls-files | grep -E '(^AGENTS|^DESIGN|^PRODUCT|\.md$|SKILL)' | grep -v -E '^(README|\.github)' | wc -l) files"
  done
done
