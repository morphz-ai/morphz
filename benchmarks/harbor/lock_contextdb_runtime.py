"""Write a new lock for an explicitly built ContextDB Runtime; never edit historical locks."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from .run_benchmark import LOCK_PATH, require_contextdb_toolchain, verify_contextdb_binary
from .run_contextdb_me08_historical import build_toolchain_lock, require_clean_source


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--watcher", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    commit = require_clean_source()
    if args.output.resolve() == LOCK_PATH.resolve():
        raise ValueError("refusing to replace the frozen historical lock")
    lock = build_toolchain_lock(
        json.loads(LOCK_PATH.read_text(encoding="utf-8")),
        commit=commit, binary=args.binary, watcher=args.watcher,
    )
    require_contextdb_toolchain(lock)
    verify_contextdb_binary(args.binary, commit, linux_amd64=True)
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(lock, output, indent=2, ensure_ascii=False)
        output.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
