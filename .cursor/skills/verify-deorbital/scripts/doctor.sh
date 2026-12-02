#!/usr/bin/env bash
# doctor.sh [RUN_ID]  Read-only: is this run's instance worth driving? Exit 0 only when every check passes.
. "$(dirname "$0")/lib.sh"
[ $# -gt 0 ] && VD_RUN=$1
load_run || exit 1
bad=0
check() { if [ "$1" = ok ]; then echo "PASS $2"; else echo "FAIL $2"; bad=1; fi; }
check "$([ -z "${CLEANED:-}" ] && echo ok || echo no)" "run $RUN has not been cleaned up"
check "$(ours "$APP_PID" src/main.ts && echo ok || echo no)" "app pid $APP_PID is alive and is src/main.ts"
owner=$(ss -ltnp "sport = :$APP_PORT" 2>/dev/null | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1)
check "$([ "$owner" = "$APP_PID" ] && echo ok || echo no)" "port $APP_PORT is owned by our app (owner: ${owner:-none})"
check "$([ "$(curl -s -o /dev/null -w '%{http_code}' "$APP_URL/login")" = 200 ] && echo ok || echo no)" "GET /login answers 200"
if [ -f "$RUN_DIR/session.cookie" ]; then
  check "$([ "$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $(cat "$RUN_DIR/session.cookie")" "$APP_URL/api/bots")" = 200 ] && echo ok || echo no)" "GET /api/bots answers 200 with the run's session"
else
  echo "INFO not signed in yet: run vd.mjs signin"
fi
check "$(grep -qF "data in $RUN_DIR/data" "$RUN_DIR/logs/app.log" && echo ok || echo no)" "app uses this run's data dir"
check "$([ "$(revision)" = "$REV" ] && echo ok || echo no)" "code unchanged since launch (launched $REV, now $(revision))"
check "$(ours "$FAKE_PID" fake-openrouter.mjs && curl -sf "$FAKE_URL/control/queue" >/dev/null && echo ok || echo no)" "fake OpenRouter (pid $FAKE_PID) answers"
if [ -f "$RUN_DIR/browser.env" ]; then
  . "$RUN_DIR/browser.env"
  check "$(curl -sf "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null && echo ok || echo no)" "browser on CDP port $CDP_PORT answers"
fi
check "$([ -d "$VD_TOOLS/node_modules/playwright-core" ] && echo ok || echo no)" "playwright-core installed (run scripts/setup-tools.sh if not)"
exit $bad
