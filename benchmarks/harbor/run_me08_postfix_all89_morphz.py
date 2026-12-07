#!/usr/bin/env python3
"""Validate the frozen ME-08 v6 launch plan without starting a benchmark."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
from pathlib import Path
from typing import Any


REPO_ROOT = Path(__file__).resolve().parents[2]
REPLAY_COMMIT = "09477921ae35ac94823cb026bf5394a9445b6667"
ARCHIVE = (
    REPO_ROOT / "docs/research/paper_evaluation/artifacts"
    / "me08_current_runtime_d6e6d80_all89_20260828/launcher_manifest.json"
)
REPLAY_HELP = (
    f"ME-08 v6 is archived. To replay it, use a dedicated checkout of {REPLAY_COMMIT} "
    "and the original pinned binaries. This checkout only supports validate."
)


def _frozen_input(path: str, expected_sha256: str) -> bytes:
    result = subprocess.run(
        ["git", "show", f"{REPLAY_COMMIT}:{path}"],
        cwd=REPO_ROOT, capture_output=True, check=False,
    )
    if result.returncode:
        raise RuntimeError(
            f"Missing archived Git input {REPLAY_COMMIT}:{path}; use a checkout with that history"
        )
    if hashlib.sha256(result.stdout).hexdigest() != expected_sha256:
        raise RuntimeError(f"Archived {path} does not match the original launch manifest SHA-256")
    return result.stdout


def validate_archive() -> dict[str, Any]:
    archive = json.loads(ARCHIVE.read_bytes())
    if archive["infrastructure_git_commit"] != REPLAY_COMMIT:
        raise RuntimeError("ME-08 archive points to an unexpected infrastructure commit")
    _frozen_input("benchmarks/harbor/run_me08_postfix_all89_morphz.py", archive["launcher_sha256"])
    lock = json.loads(_frozen_input("benchmarks/harbor/toolchain.lock.json", archive["toolchain_lock_sha256"]))
    first = json.loads(_frozen_input("benchmarks/harbor/first_40_tasks_v1.json", archive["first_40_manifest_sha256"]))
    remaining = json.loads(_frozen_input("benchmarks/harbor/remaining_49_tasks_v1.json", archive["remaining_49_manifest_sha256"]))
    dataset = lock["terminal_bench"]
    runtime = lock["runtime"]
    model = lock["model"]
    if (
        first != archive["first_40_manifest"] or remaining != archive["remaining_49_manifest"]
        or remaining["prior_task_set_sha256"] != archive["first_40_manifest_sha256"]
        or any(m[key] != dataset[key] for m in (first, remaining) for key in ("dataset", "registry_ref"))
        or remaining["source_commit"] != dataset["source_commit"]
        or runtime["git_commit"] != archive["runtime_commit"]
        or runtime["binary_sha256"] != archive["runtime_binary_sha256"]
        or model["physical_model"] != archive["model"]
        or model["reasoning_effort"] != archive["reasoning_effort"]
        or model["fallback"] is not archive["fallback"]
    ):
        raise RuntimeError("ME-08 frozen inputs differ from the original launch manifest")

    cohorts = first["cohorts"]
    first_tasks = cohorts["prior_first_20"] + cohorts["prior_second_20"]
    tasks = first_tasks + remaining["tasks"]
    if len(first_tasks) != 40 or len(remaining["tasks"]) != 49 or len(set(tasks)) != 89 or tasks != archive["tasks"]:
        raise RuntimeError("ME-08 archive must bind the same 89 unique tasks in order")

    return archive


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("validate", "full"))
    parser.add_argument("--output-root", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.mode != "validate" or args.output_root is not None:
        parser.error(REPLAY_HELP)
    archive = validate_archive()
    print(json.dumps({
        "protocol": archive["protocol"],
        "validated": True,
        "archived_only": True,
        "task_count": len(archive["tasks"]),
        "concurrency_per_arm": archive["concurrency_per_arm"],
        "run_arms": archive["run_arms"],
        "runtime_commit": archive["runtime_commit"],
        "runtime_binary_sha256": archive["runtime_binary_sha256"],
        "replay_checkout": archive["infrastructure_git_commit"],
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
