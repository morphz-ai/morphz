#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 ]]; then
  printf 'usage: %s SCREEN COMMAND [ARGUMENT ...]\n' "$0" >&2
  exit 2
fi
screen=$1
shift
case "$screen" in
  1280x1024x24|1920x1200x24) ;;
  *)
    printf 'unsupported CI display size: %s\n' "$screen" >&2
    exit 2
    ;;
esac

# xvfb-run opens its diagnostic path itself. /dev/stderr may not be
# reopenable when CI captures output from an unprivileged container.
xvfb_log=$(mktemp -t morphz-ci-xvfb.XXXXXXXX)
trap 'rm -f -- "$xvfb_log"' EXIT
if xvfb-run -a --error-file="$xvfb_log" \
  --server-args="-screen 0 $screen -noreset" "$@"; then
  exit 0
else
  result=$?
fi
if [[ -s "$xvfb_log" ]]; then
  printf 'Xvfb diagnostics:\n' >&2
  tail -n 160 -- "$xvfb_log" >&2 || :
fi
exit "$result"
