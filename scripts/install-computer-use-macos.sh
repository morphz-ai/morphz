#!/bin/sh
# Shipped next to the helper in verified macOS Runtime and Edge archives.
# Install without opening the app or requesting any permissions.
set -eu
major=$(/usr/bin/sw_vers -productVersion | cut -d. -f1)
case "$major" in ''|*[!0-9]*) exit 1 ;; esac
[ "$major" -ge 14 ] || exit 0

name="Morphz Computer Use.app"
app_dir="${HOME:?}/Applications"
source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
source_app="$source_dir/$name"
verify() {
  [ ! -L "$1" ] && [ -x "$1/Contents/MacOS/MorphzComputer" ] &&
    [ ! -L "$1/Contents/MacOS/MorphzComputer" ] &&
    /usr/bin/codesign --verify --strict -R='identifier "ai.morphz.computer-use"' "$1"
}

# Keep the exact app which owns the user's current approval, including a
# bundled helper used by a standalone Edge. Never replace or re-sign it.
for root in "$app_dir" /Applications \
  "$app_dir/Morphz.app/Contents/Helpers" /Applications/Morphz.app/Contents/Helpers; do
  if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then
    verify "$root/$name" || {
      printf 'Existing helper is invalid, leaving it untouched: %s\n' "$root/$name" >&2
      exit 1
    }
    printf 'Using existing %s\n' "$root/$name"
    exit 0
  fi
done

verify "$source_app"
mkdir -p "$app_dir"
stage=$(mktemp -d "$app_dir/.morphz-cu.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
/usr/bin/ditto "$source_app" "$stage/$name"
verify "$stage/$name"
/bin/mv -n "$stage/$name" "$app_dir/"
verify "$app_dir/$name"
printf 'Installed %s. Open it to grant screen recording and accessibility access.\n' "$app_dir/$name"
