# Shared by the verify-deorbital scripts. Source it; do not run it.
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../../../.." && pwd)
VD_ROOT=${VD_ROOT:-/tmp/verify-deorbital}
VD_TOOLS=${VD_TOOLS:-$HOME/.cache/verify-deorbital/tools}

# Load the state of a run: $VD_RUN (a run id or a run dir), else the newest run launch.sh started.
load_run() {
  local run=${VD_RUN:-}
  if [ -z "$run" ] && [ -L "$VD_ROOT/latest" ]; then run=$(readlink "$VD_ROOT/latest"); fi
  case "$run" in /*) RUN_DIR=$run ;; *) RUN_DIR=$VD_ROOT/$run ;; esac
  [ -n "$run" ] && [ -f "$RUN_DIR/state.env" ] || { echo "no run found: launch one with scripts/launch.sh, or set VD_RUN" >&2; return 1; }
  # shellcheck disable=SC1091
  . "$RUN_DIR/state.env"
}

# True when $1 is a live process whose command line contains $2. Guards against a reused pid.
ours() { [ -n "${1:-}" ] && [ -r "/proc/$1/cmdline" ] && tr '\0' ' ' < "/proc/$1/cmdline" | grep -qF -- "$2"; }

# A fingerprint of the code a run was started from: HEAD plus any uncommitted change under src/.
revision() { echo "$(git -C "$REPO" rev-parse --short HEAD)+$(git -C "$REPO" diff HEAD -- src | sha1sum | cut -c1-8)"; }
