#!/bin/sh
# Shipped next to the helper in verified macOS Runtime and Edge archives.
# Install without launching AppKit, reconnecting any node or requesting permissions.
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

build() {
  version=$(/usr/bin/plutil -extract CFBundleVersion raw "$1/Contents/Info.plist") || return 1
  case "$version" in ''|*[!0-9]*|0) return 1 ;; esac
  printf '%s\n' "$version"
}

verify "$source_app"
new=$(build "$source_app")
manifest="$source_app/Contents/Resources/computer-use.json"
[ "$(/usr/bin/plutil -extract protocol raw "$manifest")" = 3 ] &&
  [ "$(/usr/bin/plutil -extract local_control raw "$manifest")" = true ] &&
  [ "$(/usr/bin/plutil -extract verified_peer raw "$manifest")" = true ] || {
    echo 'Missing local takeover or authenticated peer support in the packaged helper.' >&2
    exit 1
  }

# Use exactly the same precedence as standalone Runtime. Do not shadow a
# signed Desktop or modify a system-wide installation to obtain a newer build.
existing=
for root in "$app_dir" /Applications \
  "$app_dir/Morphz.app/Contents/Helpers" /Applications/Morphz.app/Contents/Helpers; do
  if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then
    verify "$root/$name" || {
      printf 'Existing helper is invalid, leaving it untouched: %s\n' "$root/$name" >&2
      exit 1
    }
    existing="$root/$name"
    old=$(build "$existing")
    if [ "$old" -ge "$new" ]; then
      printf 'Using existing %s (build %s)\n' "$existing" "$old"
      exit 0
    fi
    if [ "$root" != "$app_dir" ]; then
      printf 'Update %s (build %s) through its owning installation to build %s for local takeover.\n' "$existing" "$old" "$new" >&2
      exit 0
    fi
    break
  fi
done

mkdir -p "$app_dir"
stage=$(mktemp -d "$app_dir/.morphz-cu.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
/usr/bin/ditto "$source_app" "$stage/$name"
verify "$stage/$name"
if [ -n "$existing" ]; then
  # Do not even run a staged binary from a different signing identity. In
  # particular, an ad-hoc signature has no signing leaf and cannot upgrade.
  requirement=$(/usr/bin/codesign -d -r- "$existing" 2>&1 | sed -n 's/^designated => //p')
  if [ -z "$requirement" ] ||
     ! /usr/bin/codesign --verify --strict -R="$requirement" "$stage/$name" 2>/dev/null ||
     ! /usr/bin/codesign -d --extract-certificates="$stage/installed-" "$existing" 2>/dev/null ||
     ! /usr/bin/codesign -d --extract-certificates="$stage/staged-" "$stage/$name" 2>/dev/null ||
     ! /usr/bin/cmp -s "$stage/installed-0" "$stage/staged-0"; then
    printf 'Kept %s (build %s). Use build %s with the same stable signing identity for local takeover.\n' "$existing" "$old" "$new" >&2
    exit 0
  fi
  rm -f "$stage"/installed-* "$stage"/staged-*
  # A staged helper only runs the non-UI update command. Revalidate both
  # designated requirements under exclusive locks before atomic exchange.
  # Never clean up a previous installation if the update was interrupted.
  trap - EXIT
  status=0
  "$stage/$name/Contents/MacOS/MorphzComputer" --install-update || status=$?
  case "$status" in
    0)
      printf 'Updated %s to build %s. Previous copy retained at %s\n' "$existing" "$new" "$stage/$name" ;;
    1)
      rm -rf "$stage"
      printf 'Kept %s (build %s). Update to build %s for local takeover.\n' "$existing" "$old" "$new" >&2 ;;
    *)
      printf 'Could not confirm the update of %s. Check both copies before retrying. Staging path: %s\n' "$existing" "$stage" >&2
      exit 1 ;;
  esac
  exit 0
fi
/bin/mv -n "$stage/$name" "$app_dir/"
verify "$app_dir/$name"
printf 'Installed %s. Open it to grant screen recording and accessibility access.\n' "$app_dir/$name"
