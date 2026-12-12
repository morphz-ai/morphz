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
# Standalone builds follow Desktop's signing policy. A bundled build already
# supplies the resolved identity. Keep the native-only development path.
identity="${MORPHZ_CODESIGN_IDENTITY:-}"
if [[ -z "$identity" || "$identity" == auto ]]; then
  if command -v node >/dev/null 2>&1; then
    identity="$(cd "$root" && node --input-type=module -e '
      import {resolveMacSigningConfig} from "./application/scripts/mac-codesign.mjs";
      process.stdout.write(resolveMacSigningConfig().identity);
    ')"
  elif [[ "$identity" == auto ]]; then
    echo "Specify MORPHZ_CODESIGN_IDENTITY when building without Node." >&2
    exit 1
  elif /usr/bin/security find-identity -v -p codesigning | grep -E '"Morphz Local Dev"$' >/dev/null; then
    identity="Morphz Local Dev"
  else
    identity="-"
  fi
fi
flags=(--options runtime --timestamp=none)
if [[ "$identity" == "Developer ID Application:"* ]]; then flags=(--options runtime --timestamp); fi
if [[ "$identity" == "-" ]]; then
  echo "Ad-hoc signature. macOS may require screen and accessibility approval again after a rebuild." >&2
fi
/usr/bin/codesign --sign "$identity" "${flags[@]}" "$app"
/usr/bin/codesign --verify --strict "$app"
