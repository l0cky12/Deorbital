#!/usr/bin/env bash
# run-one.sh <rid> <task> <arm> <port>
set -uo pipefail
rid=$1 task=$2 arm=$3 port=$4
dir=/tmp/eval/runs/$rid
mkdir -p "$dir/cfg"
cp -a /tmp/eval/arms/$arm-$task "$dir/repo"
rm -f "$dir/repo/node_modules"
cp -a /tmp/eval/nm/node_modules "$dir/repo/node_modules"
cp ~/.claude/.credentials.json "$dir/cfg/.credentials.json"; chmod 600 "$dir/cfg/.credentials.json"
start=$(date +%s)
cd "$dir/repo"
env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u CLAUDE_CODE_SESSION_ID -u CLAUDE_CODE_CHILD_SESSION -u CLAUDE_CODE_SESSION_ATTENDED -u CLAUDE_CODE_MESSAGING_SOCKET -u CLAUDE_CODE_MESSAGING_TOKEN -u CLAUDE_CODE_CHILD_NOTES_DIR -u CLAUDE_PID -u AI_AGENT \
  CLAUDE_CONFIG_DIR="$dir/cfg" CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 PORT=$port \
  timeout 2700 claude -p "$(cat /tmp/eval/prompts/$task.txt)" --model claude-sonnet-5-5 --output-format stream-json --verbose \
  --permission-mode bypassPermissions --disable-slash-commands --disallowedTools WebFetch WebSearch --max-budget-usd 6 --no-session-persistence \
  < /dev/null > "$dir/transcript.jsonl" 2> "$dir/stderr.txt"
code=$?
echo "{\"exit\":$code,\"seconds\":$(( $(date +%s) - start ))}" > "$dir/meta.json"
rm -rf "$dir/cfg"
