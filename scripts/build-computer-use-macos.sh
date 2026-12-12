#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
src="$root/morphz/src/computer_use"
app="${1:-$root/target/Morphz Computer Use.app}"
if [[ -e "$app" ]]; then echo "Output exists. Choose an empty destination." >&2; exit 1; fi
mkdir -p "$app/Contents/MacOS"
cp "$src/Info.plist" "$app/Contents/Info.plist"
xcrun clang -fobjc-arc -fblocks -O2 -mmacosx-version-min=14.0 -Wall -Werror \
  -framework AppKit -framework ScreenCaptureKit -framework ApplicationServices -framework Security -framework ImageIO \
  "$src/helper.m" "$src/macos.m" -o "$app/Contents/MacOS/MorphzComputer"
identity="${MORPHZ_CODESIGN_IDENTITY:--}"
flags=(--options runtime)
if [[ "$identity" != "-" ]]; then flags+=(--timestamp); fi
/usr/bin/codesign --sign "$identity" "${flags[@]}" "$app"
/usr/bin/codesign --verify --strict "$app"
