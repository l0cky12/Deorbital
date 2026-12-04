#!/bin/sh
# Removes what install-all.sh put in place, and nothing else: the window's program, launcher and icons,
# the client's command and launcher, and the config line that records the repo path.
# The laptop's pairing, the window's address file and its sign-in stay, unless you pass --purge.
#   ./uninstall-all.sh [--purge]
set -eu
bin_dir="${HOME}/.local/bin"
data_dir="${XDG_DATA_HOME:-$HOME/.local/share}"
config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
conf_dir="$config_home/deorbital"
app_id=io.github.l0cky12.Deorbital
client_id=io.github.l0cky12.Deorbital.Client

purge=
case "${1:-}" in
  "") ;;
  --purge) purge=1 ;;
  *)
    echo "Usage: $0 [--purge]" >&2
    exit 2
    ;;
esac

# Same rule as install-all.sh, so both scripts agree on which paths they touch.
for path in "$bin_dir/deorbital-desktop" "$data_dir/applications"; do
  case "$path" in
    *[\"\`\$\\%]*)
      echo "The path $path holds one of \" \` \$ \\ %, which a launcher file cannot use as is." >&2
      exit 1
      ;;
  esac
done

hicolor="$data_dir/icons/hicolor"
rm -f \
  "$bin_dir/deorbital-desktop" \
  "$bin_dir/deorbital-client" \
  "$data_dir/applications/$app_id.desktop" \
  "$data_dir/applications/$client_id.desktop" \
  "$hicolor/scalable/apps/$app_id.svg" \
  "$hicolor/256x256/apps/$app_id.png" \
  "$conf_dir/client-repo"

# A cache of an icon folder that now holds no icons at all is only a leftover of ours. Otherwise refresh it.
if [ -d "$hicolor" ]; then
  if [ -z "$(find "$hicolor" -type f ! -name icon-theme.cache -print | head -n 1)" ]; then
    rm -f "$hicolor/icon-theme.cache"
  else
    command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t "$hicolor" || true
  fi
fi
command -v update-desktop-database >/dev/null && [ -d "$data_dir/applications" ] && update-desktop-database "$data_dir/applications" || true

if [ -n "$purge" ]; then
  client_home="${DEORBITAL_CLIENT_HOME:-$config_home/deorbital-client}"
  doomed=
  for path in "$client_home" "$conf_dir/desktop-url" "$data_dir/$app_id"; do
    if [ -e "$path" ]; then doomed="$doomed${doomed:+, }$path"; fi
  done
  if [ -n "$doomed" ]; then
    echo "--purge deletes: $doomed"
    rm -rf "$client_home" "$conf_dir/desktop-url" "$data_dir/$app_id"
    echo "The server still lists this laptop. Revoke it on Deorbital's Devices page."
  else
    echo "--purge found nothing to delete."
  fi
fi

# Folders the install may have made, removed only when empty. rmdir leaves any folder that holds something.
for dir in "$hicolor/scalable/apps" "$hicolor/scalable" "$hicolor/256x256/apps" "$hicolor/256x256" \
  "$hicolor" "$data_dir/icons" "$data_dir/applications" "$data_dir" "$bin_dir" "$HOME/.local" "$conf_dir" "$config_home"; do
  rmdir "$dir" 2>/dev/null || true
done
echo "Uninstalled the Deorbital window and laptop client."
if [ -z "$purge" ]; then
  echo "Kept the laptop's pairing and the window's settings and sign-in. ./uninstall-all.sh --purge deletes them."
fi
