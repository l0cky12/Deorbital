#!/bin/sh
# Installs the whole desktop side for the current user only, no sudo: the Deorbital window (install.sh)
# and the laptop client's command and launcher. It starts neither, and it never pairs the laptop.
# Build the window first: cargo build --release (in this folder). Undo it all with uninstall-all.sh.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
bin_dir="${HOME}/.local/bin"
data_dir="${XDG_DATA_HOME:-$HOME/.local/share}"
conf_dir="${XDG_CONFIG_HOME:-$HOME/.config}/deorbital"
client_id=io.github.l0cky12.Deorbital.Client

# Same rule as install.sh: a launcher file cannot hold these characters as is. The repo path is checked too,
# because it goes into the config line the client command reads.
for path in "$bin_dir/deorbital-client" "$data_dir/applications" "$repo"; do
  case "$path" in
    *[\"\`\$\\%]*)
      echo "The path $path holds one of \" \` \$ \\ %, which a launcher file cannot use as is." >&2
      exit 1
      ;;
  esac
done
case "$repo" in
  *"
"*)
    echo "The repo path holds a line break, which the one-line config cannot hold." >&2
    exit 1
    ;;
esac
if [ ! -f "$repo/client/main.ts" ]; then
  echo "No client at $repo/client/main.ts. Run this script from inside the Deorbital repo." >&2
  exit 1
fi

# 1. The window. install.sh stops here if the window is not built yet.
"$here/install.sh"

# 2. The laptop client: a command, a launcher and the one config line that says where the repo is.
install -Dm755 "$here/deorbital-client" "$bin_dir/deorbital-client"
mkdir -p "$conf_dir"
printf '%s\n' "$repo" > "$conf_dir/client-repo.tmp"
mv "$conf_dir/client-repo.tmp" "$conf_dir/client-repo"
mkdir -p "$data_dir/applications"
while IFS= read -r line; do
  case "$line" in
    "Exec=deorbital-client "*) printf 'Exec="%s" %s\n' "$bin_dir/deorbital-client" "${line#Exec=deorbital-client }" ;;
    *) printf '%s\n' "$line" ;;
  esac
done < "$here/$client_id.desktop" > "$data_dir/applications/$client_id.desktop.tmp"
mv "$data_dir/applications/$client_id.desktop.tmp" "$data_dir/applications/$client_id.desktop"
command -v update-desktop-database >/dev/null && update-desktop-database "$data_dir/applications" || true

echo "Installed the laptop client: $bin_dir/deorbital-client, which runs $repo/client/main.ts (recorded in $conf_dir/client-repo)."
if ! command -v node >/dev/null; then
  echo "Note: node is not on PATH here. The client needs Node 22.18 or newer on the PATH the launcher sees."
fi
if [ -n "${WAYLAND_DISPLAY:-}" ] || [ "${XDG_SESSION_TYPE:-}" = "wayland" ]; then
  echo "Note: this is a Wayland session. The window works here, but the client itself only runs on X11 for now and says so when started."
fi
# Pairing is the owner's step, once per laptop. This script only prints how.
echo "Next, pair this laptop once: make a pairing code on Deorbital's Devices page, then run"
echo "  $bin_dir/deorbital-client pair <server URL> <pairing code>"
echo "Then start the client with 'Deorbital laptop client' in your launcher, or: $bin_dir/deorbital-client run"
