"""Measure a fixed interval of real Runtime usage without reading conversations.

One record per persisted usage event, including cold requests and billed retries.
No task success, cache hit, or Delta-mode filter. Use a fresh lower bound when
changing binaries. This tool never sends a request or obtains a model credential.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
from collections import defaultdict
from dataclasses import asdict, dataclass
from pathlib import Path

# The rowid seek bounds SQLite work even if there is no usage in the interval.
# Project only short identifiers and counters. Never export the raw provider log.
PAGE = 512
QUERY = """
SELECT substr(coalesce(payload->>'$.model_binding.physical_model',
                       payload->>'$.model', 'unknown'), 1, 256),
       payload->>'$.usage.input_tokens',
       payload->>'$.usage.cached_input_tokens',
       payload->>'$.usage.uncached_input_tokens',
       payload->>'$.usage.cache_write_input_tokens',
       payload->>'$.usage.output_tokens',
       payload->>'$.usage.total_tokens'
FROM events
WHERE rowid > ? AND rowid <= ? AND topic = 'runtime/model_usage'
ORDER BY rowid LIMIT ?
"""


@dataclass
class Usage:
    requests: int = 0
    zero_hits: int = 0
    input: int = 0
    cached: int = 0
    uncached: int = 0
    cache_write: int = 0
    output: int = 0
    incomplete: int = 0

    def record(self, tokens, read, ordinary, write, output, total):
        self.requests += 1
        write = 0 if write is None else write
        if any(n is not None and (type(n) is not int or n < 0)
               for n in (tokens, read, ordinary, write, output, total)):
            raise ValueError("invalid usage counter")
        if tokens is None or output is None:
            self.incomplete += 1
            return
        if total is not None and total != tokens + output:
            raise ValueError("inconsistent input and output")
        self.input += tokens
        self.output += output
        if read is None:
            if ordinary is None and tokens != write:
                self.incomplete += 1
                return
            read = tokens - write - (ordinary or 0)
        if read < 0 or tokens < read + write or (
            ordinary is not None and tokens != ordinary + read + write
        ):
            raise ValueError("inconsistent cache attribution")
        self.cached += read
        self.uncached += tokens - read - write
        self.cache_write += write
        self.zero_hits += int(read == 0 and tokens > 0)

    def report(self):
        result = asdict(self)
        result["hit_rate"] = self.cached / self.input if self.input and not self.incomplete else None
        if self.incomplete:
            for key in ("input", "cached", "uncached", "cache_write", "output", "zero_hits"):
                result[key] = None
        return result


def measure(path: Path, after: int, through: int | None = None):
    conn = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        conn.execute("pragma query_only=on")
        latest = conn.execute("select coalesce(max(rowid), 0) from events").fetchone()[0]
        through = latest if through is None else through
        if not 0 <= after <= through <= latest:
            raise ValueError("require 0 <= after <= through <= latest event")
        overall = Usage()
        models = defaultdict(Usage)
        for start in range(after, through, PAGE):
            for model, *counts in conn.execute(QUERY, (start, min(through, start + PAGE), PAGE)):
                models[model].record(*counts)
                overall.record(*counts)
        return {
            "after": after,
            "through": through,
            "overall": overall.report(),
            "models": {model: row.report() for model, row in sorted(models.items())},
        }
    finally:
        conn.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--after", type=int, required=True, help="exclusive starting event rowid")
    parser.add_argument("--through", type=int, help="inclusive ending rowid, default latest at start")
    args = parser.parse_args()
    print(json.dumps(measure(args.database, args.after, args.through), indent=2))
