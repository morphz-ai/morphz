#!/bin/bash
# Exercise the actual archive and installer without launching the helper or
# touching the user's Applications folder, Keychain, or macOS permissions.
set -euo pipefail
work="$(mktemp -d "${TMPDIR:-/tmp}/morphz-package.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
app="Morphz Computer Use.app"
exe="Contents/MacOS/MorphzComputer"
installer="install-computer-use-macos.sh"
xcrun clang -fobjc-arc -O2 -mmacosx-version-min=14.0 -Wall -Werror \
  -framework Foundation -framework Security \
  "$(dirname "$0")/../morphz/src/computer_use/tests/upgrade.m" -o "$work/upgrade"
"$work/upgrade" "$work"
archive="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
tar -xzf "$archive" -C "$work" "$app" "$installer"
cd "$work"
/usr/bin/lipo "$app/$exe" -verify_arch "$2"
/usr/bin/codesign --verify --strict -R='identifier "ai.morphz.computer-use"' "$app"
[[ "$(/usr/bin/plutil -extract protocol raw "$app/Contents/Resources/computer-use.json")" == 3 ]]
[[ "$(/usr/bin/plutil -extract local_control raw "$app/Contents/Resources/computer-use.json")" == true ]]
[[ "$(/usr/bin/plutil -extract verified_peer raw "$app/Contents/Resources/computer-use.json")" == true ]]
if /usr/bin/codesign -dv "$app" 2>&1 | grep -q '^Signature=adhoc'; then
  for key in MZRuntimeCDHash MZEdgeCDHash; do
    [[ "$(/usr/bin/plutil -extract "$key" raw "$app/Contents/Info.plist")" =~ ^[a-f0-9]{40}$ ]]
  done
  if tar -tzf "$archive" | grep -Fx 'morphz-edge' >/dev/null; then
    bin=morphz-edge
    key=MZEdgeCDHash
  else
    bin=morphz
    key=MZRuntimeCDHash
  fi
  tar -xzf "$archive" -C "$work" "$bin"
  hash="$(/usr/bin/codesign -dv --arch "$2" --verbose=3 "$bin" 2>&1 | sed -n 's/^CDHash=//p')"
  [[ "$hash" == "$(/usr/bin/plutil -extract "$key" raw "$app/Contents/Info.plist")" ]]
fi

# On a signing host, pass an absolute path to an earlier release as $3.
# Operate on the clone only. CI can exercise the same transaction without
# access to a signing identity via the Foundation test above.
if [[ -n "${3:-}" ]]; then
  [[ "$3" == /* && "$2" == "$(uname -m)" ]]
  export HOME="$work/signed home"
  clone="$HOME/Applications/$app"
  /usr/bin/ditto "$3" "$clone"
  previous=$(stat -f '%i' "$clone/$exe")
  sh "$installer"
  cmp "$clone/$exe" "$app/$exe"
  saved=("$HOME"/Applications/.morphz-cu.*/"$app/$exe")
  [[ ${#saved[@]} == 1 && "$(stat -f '%i' "${saved[0]}")" == "$previous" ]]
  cmp "${saved[0]}" "$3/$exe"
fi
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

# Even an older correctly sealed build must not be replaced by an
# incompatible signature. Use a temporary ad-hoc identity, never a Keychain.
export HOME="$work/legacy"
legacy="$HOME/Applications/$app"
/usr/bin/ditto "$app" "$legacy"
/usr/bin/plutil -replace CFBundleVersion -string 9 "$legacy/Contents/Info.plist"
rm "$legacy/Contents/Resources/computer-use.json"
/usr/bin/codesign --force --sign - --timestamp=none "$legacy"
old=$(stat -f '%i' "$legacy/$exe")
sh "$installer" > "$work/old.log" 2>&1
grep -q 'same stable signing identity' "$work/old.log"
[[ "$(stat -f '%i' "$legacy/$exe")" == "$old" ]]
[[ ! -e "$legacy/Contents/Resources/computer-use.json" ]]
export HOME="$work/test home"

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
