#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -f "$work/native" "$work/trust" "$work/window" "$work/text"; rmdir "$work"' EXIT
for name in trust native window text; do
  xcrun clang -fobjc-arc -fblocks -O2 -mmacosx-version-min=14.0 -Wall -Werror \
    -framework AppKit -framework ScreenCaptureKit -framework CoreMedia -framework VideoToolbox -framework ApplicationServices \
    "$root/morphz/src/computer_use/tests/$name.m" -o "$work/$name"
  "$work/$name"
done
