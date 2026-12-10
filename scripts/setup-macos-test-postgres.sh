#!/usr/bin/env bash
set -euo pipefail

# Only use the pinned universal PostgreSQL 16.16 binaries. Running brew install
# on the Intel runner can upgrade unrelated dependencies and compile new
# formulae from source. The app itself is never opened or installed.
asset=Postgres-2.9.7-16.dmg
url="https://github.com/PostgresApp/PostgresApp/releases/download/v2.9.7/$asset"
digest=cdd4023c68cd0a21b8de6ac7c6e325097182a44e60ab037531ba5ac713274661
root="${RUNNER_TEMP:?}/morphz-ci-postgres"
mkdir -p "$root"
verify_image() {
  [[ -f "$1" && ! -L "$1" ]] &&
    printf '%s  %s\n' "$digest" "$1" | shasum -a 256 --check --status
}
work="$(mktemp -d "$root/setup.XXXXXX")"
mount="$work/volume"
is_mounted() {
  # A failed attach can have already mounted the volume. Only act on this
  # invocation's private mount point, never a runner-wide disk identifier.
  local parent volume
  parent="$(stat -f '%d' "$work")" && volume="$(stat -f '%d' "$mount")" &&
    [[ "$volume" != "$parent" ]]
}
cleanup_image() {
  local status=$?
  if [[ -d "$mount" ]] && is_mounted; then
    hdiutil detach "$mount" || printf 'Could not clean up PostgreSQL disk image.\n' >&2
  fi
  return "$status"
}
trap cleanup_image EXIT

if ! verify_image "$root/$asset"; then
  printf 'Fetching the pinned PostgreSQL disk image.\n'
  curl --fail --silent --show-error --location \
    --proto '=https' --proto-redir '=https' \
    --connect-timeout 15 --max-time 180 --retry 2 --retry-delay 2 --retry-max-time 200 \
    --output "$work/$asset" "$url"
  if ! verify_image "$work/$asset"; then
    printf 'Checksum verification failed for %s\n' "$asset" >&2
    exit 1
  fi
  mv -f "$work/$asset" "$root/$asset"
fi

mkdir "$mount"
attach_image() {
  hdiutil attach "$root/$asset" -nobrowse -readonly -mountpoint "$mount"
}
detach_image() {
  if ! hdiutil detach "$mount"; then
    printf 'PostgreSQL disk image detach failed; retrying once.\n' >&2
    sleep 2
    hdiutil detach "$mount"
  fi
}
printf 'Mounting the SHA-256 verified PostgreSQL disk image.\n'
if ! attach_image; then
  printf 'PostgreSQL disk image attach failed; retrying once.\n' >&2
  if is_mounted; then detach_image; fi
  sleep 2
  attach_image
fi
stage="$work/postgres16"
printf 'Copying PostgreSQL 16 and its bundled libraries.\n'
ditto "$mount/Postgres.app/Contents/Versions/16" "$stage"
printf 'Detaching the staged PostgreSQL disk image.\n'
detach_image
for command in postgres initdb pg_ctl psql pg_dump pg_restore; do
  if ! version="$("$stage/bin/$command" --version)"; then
    printf 'Could not execute staged PostgreSQL tool: %s\n' "$command" >&2
    exit 1
  fi
  if [[ "$version" != "$command (PostgreSQL) 16.16 (Postgres.app)" ]]; then
    printf 'Unexpected PostgreSQL version: %s\n' "$version" >&2
    exit 1
  fi
  printf '%s\n' "$version"
done
printf 'MORPHZ_TEST_POSTGRES_BIN_DIR=%s/bin\n' "$stage" >> "${GITHUB_ENV:?}"
