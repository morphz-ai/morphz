#!/bin/bash
# Exercise the actual archive and installer without launching the helper or
# touching the user's Applications folder, Keychain, or macOS permissions.
set -euo pipefail
work="$(mktemp -d "${TMPDIR:-/tmp}/morphz-package.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
app="Morphz Computer Use.app"
exe="Contents/MacOS/MorphzComputer"
installer="install-computer-use-macos.sh"
tar -xzf "$1" -C "$work" "$app" "$installer"
cd "$work"
/usr/bin/lipo "$app/$exe" -verify_arch "$2"
/usr/bin/codesign --verify --strict -R='identifier "ai.morphz.computer-use"' "$app"
export HOME="$work/test home"
installed="$HOME/Applications/$app"
sh "$installer"
if [[ ! -e "$installed" ]]; then
  # The installer may intentionally reuse an existing system-wide app.
  [[ -x "/Applications/$app/$exe" || -x "/Applications/Morphz.app/Contents/Helpers/$app/$exe" ]]
  exit 0
fi
cmp "$app/$exe" "$installed/$exe"
original=$(stat -f '%i' "$installed/$exe")
sh "$installer"
[[ "$(stat -f '%i' "$installed/$exe")" == "$original" ]]

# A Desktop installation must not cause a new standalone identity to appear.
desktop="$HOME/Applications/Morphz.app/Contents/Helpers"
mkdir -p "$desktop"
mv "$installed" "$desktop/"
sh "$installer"
[[ ! -e "$installed" && "$(stat -f '%i' "$desktop/$app/$exe")" == "$original" ]]

# A damaged bundle must never be installed.
export HOME="$work/empty home"
printf '\n' >> "$app/Contents/Info.plist"
if sh "$installer" 2>/dev/null; then
  echo "Accepted a modified helper" >&2
  exit 1
fi
[[ ! -e "$HOME/Applications/$app" ]]
