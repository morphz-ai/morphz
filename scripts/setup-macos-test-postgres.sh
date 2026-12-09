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
mounted=false
trap 'if "$mounted"; then hdiutil detach "$mount" -quiet; fi' EXIT

if ! verify_image "$root/$asset"; then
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
hdiutil attach "$root/$asset" -quiet -nobrowse -readonly -mountpoint "$mount"
mounted=true
stage="$work/postgres16"
ditto "$mount/Postgres.app/Contents/Versions/16" "$stage"
hdiutil detach "$mount" -quiet
mounted=false
for command in postgres initdb pg_ctl psql pg_dump pg_restore; do
  "$stage/bin/$command" --version | grep -F ' (PostgreSQL) 16.16 (Postgres.app)'
done
printf 'MORPHZ_TEST_POSTGRES_BIN_DIR=%s/bin\n' "$stage" >> "${GITHUB_ENV:?}"
