#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -f "$work/native" "$work/trust" "$work/window" "$work/text" "$work/ledger" "$work/indicator"; rmdir "$work"' EXIT
for name in trust native window text ledger indicator; do
  xcrun clang -fobjc-arc -fblocks -O2 -mmacosx-version-min=14.0 -Wall -Werror \
    -framework AppKit -framework ScreenCaptureKit -framework CoreMedia -framework VideoToolbox -framework ApplicationServices -framework Security \
    "$root/morphz/src/computer_use/tests/$name.m" -o "$work/$name"
  if [[ "$name" == trust ]] && ! codesign --display "$work/$name" 2>/dev/null; then
    codesign --sign - --timestamp=none "$work/$name"
  fi
  "$work/$name"
done
