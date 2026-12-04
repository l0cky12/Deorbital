#!/bin/sh
# Installs the Deorbital desktop shell for the current user only. No sudo.
# Build it first: cargo build --release (in this folder).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
bin_dir="${HOME}/.local/bin"
data_dir="${XDG_DATA_HOME:-$HOME/.local/share}"
app_id=io.github.l0cky12.Deorbital

binary="$here/target/release/deorbital-desktop"
if [ ! -x "$binary" ]; then
  echo "No build at $binary. Run 'cargo build --release' in $here first." >&2
  exit 1
fi

# The path is quoted, so a space in it is fine. These characters would need escaping in a launcher file.
exec_path="$bin_dir/deorbital-desktop"
case "$exec_path" in
  *[\"\`\$\\%]*)
    echo "The install path $exec_path holds one of \" \` \$ \\ %, which a launcher file cannot use as is." >&2
    exit 1
    ;;
esac

install -Dm755 "$binary" "$bin_dir/deorbital-desktop"
install -Dm644 "$here/icons/deorbital.svg" "$data_dir/icons/hicolor/scalable/apps/$app_id.svg"
install -Dm644 "$here/icons/icon.png" "$data_dir/icons/hicolor/256x256/apps/$app_id.png"
# The launcher runs the binary by its full path, so it works even when ~/.local/bin is not on PATH.
mkdir -p "$data_dir/applications"
while IFS= read -r line; do
  if [ "$line" = "Exec=deorbital-desktop" ]; then
    printf 'Exec="%s"\n' "$exec_path"
  else
    printf '%s\n' "$line"
  fi
done < "$here/$app_id.desktop" > "$data_dir/applications/$app_id.desktop.tmp"
mv "$data_dir/applications/$app_id.desktop.tmp" "$data_dir/applications/$app_id.desktop"
command -v update-desktop-database >/dev/null && update-desktop-database "$data_dir/applications" || true
command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t "$data_dir/icons/hicolor" || true
echo "Installed. Pick Deorbital in your launcher, or run $bin_dir/deorbital-desktop."
