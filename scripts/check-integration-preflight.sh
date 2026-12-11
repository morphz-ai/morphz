#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 1 ]]; then
  printf 'usage: %s BASE_COMMIT\n' "$0" >&2
  exit 2
fi
cd "$(dirname -- "$0")/.."
base=$(git rev-parse --verify --end-of-options "$1^{commit}")
git merge-base --is-ancestor "$base" HEAD
if [[ -n "$(git status --porcelain=v1)" ]]; then
  printf 'Run integration preflight on a clean candidate checkout.\n' >&2
  exit 1
fi

# A successful Runtime binary build does not type-check integration tests.
# Check those targets too when Rust sources or build configuration change.
rust_changed=$(git diff --name-only --no-renames "$base" HEAD -- \
  ':(glob)**/*.rs' ':(glob)**/Cargo.toml' ':(glob)**/Cargo.lock' \
  .cargo/ rust-toolchain rust-toolchain.toml)
if [[ -n "$rust_changed" ]]; then
  bash scripts/cargo-dev.sh check --locked --workspace --all-targets --all-features
fi

# Check the generated spec against the candidate's compiled routes and types
# before any push starts the full hosted Runtime inventory.
bash scripts/cargo-dev.sh run --locked -p morphz --features remote-store --bin morphz-api-docs -- --check
perl scripts/check-diagnostic-logs.pl
# Both GitHub workflows run these before admission; failure here would skip
# every substantively selected job, even when the shipped code builds.
python3 -B -m unittest discover -s scripts/tests -p test_ci_impact.py -q
python3 -B -m unittest discover -s scripts/tests -p test_release_ci.py -q

# Run the same safeguards used by the first Linux Application job before a
# changed workflow can fail every full check remotely. Keep its native cwd.
(
  cd application
  node --test \
    ../scripts/tests/application-cognitive-ci-setup.test.mjs \
    ../scripts/tests/application-electron-ci-setup.test.mjs \
    ../scripts/tests/application-runtime-ci-coverage.test.mjs \
    ../scripts/tests/ci-ubuntu-archives.test.mjs
  # Catch stale published input-format identities and Host manifest fixtures
  # before they fail an otherwise long complete Application inventory.
  npm test -- tests/agent-tools.test.ts tests/application-names.test.ts tests/browser-edge.test.ts
)
dashboard_changed=$(git diff --name-only "$base" HEAD -- \
  dashboard/ application/packages/core/ sdk/typescript/ third_party/npm/)
if [[ -n "$dashboard_changed" ]]; then
  # Keep the candidate tree intact; compare emitted assets by content and
  # never print a huge minified diff in the integration output.
  candidate_dist=$(mktemp -d -t morphz-integration-dist.XXXXXXXX)
  trap 'rm -rf -- "$candidate_dist"' EXIT
  npm --prefix dashboard run build -- --outDir "$candidate_dist"
  if ! diff -qr dashboard/dist "$candidate_dist"; then
    printf 'Dashboard assets are stale. Rebuild in dashboard/ and commit dist/.\n' >&2
    exit 1
  fi
fi
