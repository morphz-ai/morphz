#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
src="$root/morphz/src/computer_use"
output="${1:-$root/target/Morphz Computer Use.app}"
if [[ -e "$output" || -L "$output" ]]; then echo "Output exists. Choose an empty destination." >&2; exit 1; fi
# Standalone builds follow Desktop's signing policy. A bundled build already
# supplies the resolved identity. Keep the native-only development path.
identity="${MORPHZ_CODESIGN_IDENTITY:-}"
if [[ -z "$identity" || "$identity" == [Aa][Uu][Tt][Oo] ]]; then
  pin="$HOME/Library/Application Support/Morphz/Development/local-codesign.sha1"
  if command -v node >/dev/null 2>&1; then
    identity="$(cd "$root" && node --input-type=module -e '
      import {resolveMacSigningConfig} from "./application/scripts/mac-codesign.mjs";
      process.stdout.write(resolveMacSigningConfig().identity);
    ')"
  elif [[ -e "$pin" || -L "$pin" ]]; then
    identity="$(cat "$pin")"
    if [[ ! "$identity" =~ ^[0-9A-Fa-f]{40}$ ]]; then
      echo "Invalid Morphz local-codesign.sha1. Expected one certificate fingerprint." >&2
      exit 1
    fi
  elif [[ -n "$identity" ]]; then
    echo "Specify MORPHZ_CODESIGN_IDENTITY when building without Node." >&2
    exit 1
  elif /usr/bin/security find-identity -v -p codesigning | grep -E '"Morphz Local Dev"$' >/dev/null; then
    identity="Morphz Local Dev"
  else
    identity="-"
  fi
fi
flags=(--options runtime --timestamp=none)
if [[ "$identity" == "Developer ID Application:"* || "${MORPHZ_CODESIGN_TIMESTAMP:-}" == "1" ]]; then flags=(--options runtime --timestamp); fi
if [[ "$identity" == "-" ]]; then
  echo "Ad-hoc signature. macOS may require screen and accessibility approval again after a rebuild." >&2
fi
# A missing or locked signing key must not leave a linker-signed executable
# at the path used for the user's next connection.
parent="$(dirname "$output")"
mkdir -p "$parent"
stage="$(mktemp -d "$parent/.morphz-cu.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
app="$stage/Morphz Computer Use.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$src/Info.plist" "$app/Contents/Info.plist"
# Advertise the protocol without launching the helper or touching TCC.
# This resource is sealed by codesign. Runtime also verifies the live peer.
printf '%s\n' '{"protocol":3,"local_control":true,"verified_peer":true}' > "$app/Contents/Resources/computer-use.json"
arch="${MORPHZ_COMPUTER_ARCH:-$(uname -m)}"
case "$arch" in
  arm64|x86_64) ;;
  *) echo "Unsupported Mac architecture: $arch" >&2; exit 1 ;;
esac
# Bind ad-hoc archives to the final binaries in this build only. These pins
# live in the signed Info.plist, never in a mutable file beside the client.
if [[ "$identity" == "-" ]]; then
  if [[ -z "${2:-}" ]]; then
    echo "Ad-hoc builds require the packaged morphz executable as argument 2." >&2
    exit 1
  fi
  seal_computer_peer() {
    local binary="$1" key="$2" hash
    /usr/bin/codesign --verify --strict "$binary"
    hash="$(/usr/bin/codesign -dv --arch "$arch" --verbose=3 "$binary" 2>&1 | sed -n 's/^CDHash=//p')"
    [[ "$hash" =~ ^[0-9a-f]{40}$ ]] || { echo "Missing packaged code hash: $key" >&2; exit 1; }
    /usr/bin/plutil -insert "$key" -string "$hash" "$app/Contents/Info.plist"
  }
  seal_computer_peer "$2" MZRuntimeCDHash
  if [[ -n "${3:-}" ]]; then seal_computer_peer "$3" MZEdgeCDHash; fi
fi
xcrun clang -arch "$arch" -fobjc-arc -fblocks -O2 -mmacosx-version-min=14.0 -Wall -Werror \
  -framework AppKit -framework ScreenCaptureKit -framework CoreMedia -framework VideoToolbox -framework ApplicationServices -framework Security -framework ImageIO \
  "$src/helper.m" "$src/macos.m" -o "$app/Contents/MacOS/MorphzComputer"
/usr/bin/codesign --sign "$identity" "${flags[@]}" "$app"
/usr/bin/codesign --verify --strict "$app"
if [[ "$identity" =~ ^[0-9A-Fa-f]{40}$ ]]; then
  /usr/bin/codesign --verify --strict -R="identifier \"ai.morphz.computer-use\" and certificate leaf = H\"$identity\"" "$app"
fi
[[ ! -e "$output" && ! -L "$output" ]] && mv "$app" "$output"
