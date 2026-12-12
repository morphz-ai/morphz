#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -f "$work/events"; rmdir "$work"' EXIT
xcrun clang -fobjc-arc -fblocks -O2 -mmacosx-version-min=14.0 -Wall -Werror \
  -framework AppKit -framework ScreenCaptureKit -framework ApplicationServices \
  "$root/morphz/src/computer_use/tests/native.m" -o "$work/events"
"$work/events"
