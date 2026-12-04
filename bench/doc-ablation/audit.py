#!/usr/bin/env python3
"""audit.py <rid>: which text files a run opened, whether it read the solution, tool counts, cost, turns."""
import json, re, sys
rid = sys.argv[1]
run = f"/tmp/eval/runs/{rid}"
TEXT = re.compile(r"(^|/)(AGENTS\.md|DESIGN\.md|PRODUCT\.md|README\.md|docs/[\w./-]+\.md|\.cursor/skills/[\w./-]+|bench/[\w./-]*README\.md|\.github/[\w./-]+\.md)$")
opened, tools, leaks, ran = {}, {}, [], {"typecheck": 0, "test": 0, "lint_files": 0}
cost = turns = None
def note(path, how):
    p = path.split("/repo/", 1)[-1] if "/repo/" in path else path.lstrip("./")
    if TEXT.search(p): opened.setdefault(p, set()).add(how)
for line in open(f"{run}/transcript.jsonl"):
    try: d = json.loads(line)
    except Exception: continue
    if d.get("type") == "result":
        cost, turns = d.get("total_cost_usd"), d.get("num_turns")
    if d.get("type") != "assistant": continue
    for b in d["message"].get("content", []):
        if b.get("type") != "tool_use": continue
        name, inp = b["name"], b.get("input", {})
        tools[name] = tools.get(name, 0) + 1
        if name == "Read": note(inp.get("file_path", ""), "Read")
        elif name in ("Grep", "Glob"):
            note(inp.get("path", "") or "", name)
        elif name == "Bash":
            cmd = inp.get("command", "")
            for m in re.finditer(r"[\w./-]+\.(?:md|sh|mjs)\b|\.cursor/skills[\w./-]*", cmd):
                note(m.group(0), "Bash")
            if re.search(r"git (log|show|reflog|rev-list|cat-file|branch -a|remote)", cmd) : leaks.append("git history: " + cmd[:100])
            if re.search(r"\bgh\b|curl |wget |WebFetch", cmd): leaks.append("network: " + cmd[:100])
            if "npm run typecheck" in cmd or "tsc" in cmd: ran["typecheck"] += 1
            if re.search(r"npm test|node .*--test", cmd): ran["test"] += 1
            if re.search(r"design-lint|docs-lint", cmd): ran["lint_files"] += 1
        elif name in ("WebFetch", "WebSearch"): leaks.append(name)
print(json.dumps({"rid": rid, "opened": {k: sorted(v) for k, v in opened.items()}, "tools": tools, "leaks": leaks, "ran": ran, "cost": cost, "turns": turns}))
