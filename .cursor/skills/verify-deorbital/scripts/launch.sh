#!/usr/bin/env bash
# launch.sh [RUN_ID] [VAR=value ...]
# Start a disposable Deorbital plus a fake OpenRouter, on free ports, with an empty data dir.
# Extra VAR=value arguments are added to the app's environment (for example DEORBITAL_ALLOW_PRIVATE_NETWORKS=1).
# Prints the run's state; later scripts find the run through $VD_ROOT/latest, or through VD_RUN=<RUN_ID>.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
RUN=${1:-$(date +%Y%m%d-%H%M%S)-$$}; [ $# -gt 0 ] && shift
RUN_DIR=$VD_ROOT/$RUN
[ -e "$RUN_DIR" ] && { echo "run $RUN already exists at $RUN_DIR" >&2; exit 1; }
mkdir -p "$RUN_DIR"/{data,evidence,logs}
free_port() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
APP_PORT=$(free_port); FAKE_PORT=$(free_port)
WAKE_SECRET="verify-deorbital-wake-secret-0123456789"
PASSWORD="verify-deorbital-password"

setsid node "$HERE/fake-openrouter.mjs" "$FAKE_PORT" > "$RUN_DIR/logs/fake.log" 2>&1 &
FAKE_PID=$!
env -C "$REPO" DEORBITAL_DATA_DIR="$RUN_DIR/data" PORT="$APP_PORT" HOST=127.0.0.1 \
  DEORBITAL_OPENROUTER_URL="http://127.0.0.1:$FAKE_PORT/api/v1" DEORBITAL_WAKE_SECRET="$WAKE_SECRET" "$@" \
  setsid node --disable-warning=ExperimentalWarning src/main.ts > "$RUN_DIR/logs/app.log" 2>&1 &
APP_PID=$!

cat > "$RUN_DIR/state.env" <<STATE
RUN=$RUN
RUN_DIR=$RUN_DIR
REPO=$REPO
APP_PORT=$APP_PORT
APP_URL=http://127.0.0.1:$APP_PORT
FAKE_PORT=$FAKE_PORT
FAKE_URL=http://127.0.0.1:$FAKE_PORT
APP_PID=$APP_PID
FAKE_PID=$FAKE_PID
WAKE_SECRET=$WAKE_SECRET
PASSWORD=$PASSWORD
REV=$(revision)
STATE
ln -sfn "$RUN" "$VD_ROOT/latest"

# Ready means usable: the app logged its listen line and its sign-in status answers, and the fake answers.
# Every other route needs a session: `vd.mjs signin` makes one.
for _ in $(seq 1 100); do
  if grep -q "Deorbital is running" "$RUN_DIR/logs/app.log" 2>/dev/null \
    && [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$APP_PORT/api/auth/status")" = 200 ] \
    && curl -sf "http://127.0.0.1:$FAKE_PORT/control/queue" > /dev/null; then
    cat "$RUN_DIR/state.env"; echo "ready: VD_RUN=$RUN (run vd.mjs signin next)"; exit 0
  fi
  sleep 0.2
done
echo "not ready after 20s; app log:" >&2; tail -20 "$RUN_DIR/logs/app.log" >&2
"$HERE/cleanup.sh" "$RUN" >&2 || true
exit 1
