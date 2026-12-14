"""Measure a fixed interval of real Runtime usage without reading conversations.

Account for each physical attempt, including cold requests and billed retries.
Reconcile Runtime streaming starts with later usage. Retain metered totals as
a diagnostic when an interrupted or in-flight attempt has no usage, but withhold
the complete rate. Use a fresh lower bound when changing binaries. This tool
never sends a request or obtains a model credential. The comparison unit uses
the frozen prefix-cache evaluation weights, not money or subscription usage.
Use the Runtime's verified task ledger for provider-specific billing.
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
from collections import defaultdict
from dataclasses import asdict, dataclass
from pathlib import Path

# Same linear reference as context_maintenance_eval::weights. Keep tenths
# integral across the entire interval. Never round individual request costs.
REFERENCE_TENTHS = {"uncached": 10, "cached": 1, "cache_write": 10, "output": 40}

# A resumed Activation can restart the local request counter at zero.
# Check the precise, Runtime-issued suffix against its own activation, even
# when the shadow observation was missing or tagged it as the first request.
RETRY_SUFFIX = re.compile(r"_response_retry_(?:claim_[0-9]+_)?[0-9]+")

# The rowid seek bounds SQLite work even if there is no usage in the interval.
# Force a primary-key seek: with a topic index SQLite may otherwise fetch
# *all* rows for both topics and sort them before applying the page limit.
# Project only short identifiers and counters. Never export the raw provider log.
PAGE = 512
QUERY = """
SELECT topic,
       CASE WHEN json_type(payload, '$.attempt_id') = 'text'
                  AND length(payload->>'$.attempt_id') BETWEEN 1 AND 512
            THEN payload->>'$.attempt_id' END,
       substr(coalesce(payload->>'$.model_binding.physical_model',
                       payload->>'$.model', 'unknown'), 1, 256),
       CASE WHEN payload->>'$.context_shadow.view.new_seed' = 1 THEN 'new_seed'
            WHEN payload->>'$.context_shadow.view.delta' = 1 THEN 'continued'
            WHEN payload->>'$.context_shadow.view.delta' = 0 THEN 'full'
            ELSE 'unknown' END,
       payload->>'$.context_shadow.view.retry',
       CASE WHEN json_type(payload, '$.activation_id') = 'text'
                  AND length(payload->>'$.activation_id') BETWEEN 1 AND 512
            THEN payload->>'$.activation_id' END,
       json_type(payload, '$.charge') = 'object',
       payload->>'$.usage.input_tokens',
       payload->>'$.usage.cached_input_tokens',
       payload->>'$.usage.uncached_input_tokens',
       payload->>'$.usage.cache_write_input_tokens',
       payload->>'$.usage.output_tokens',
       payload->>'$.usage.total_tokens',
       payload->>'$.usage.reasoning_tokens'
FROM events NOT INDEXED
WHERE rowid > ? AND rowid <= ?
  AND (topic = 'runtime/model_usage' OR
       (topic = 'runtime/model_attempt_state' AND payload->>'$.state' = 'streaming'))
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
    reasoning: int | None = 0
    incomplete: int = 0

    def record(self, tokens, read, ordinary, write, output, total, reasoning=None):
        self.requests += 1
        write = 0 if write is None else write
        if any(n is not None and (type(n) is not int or n < 0)
               for n in (tokens, read, ordinary, write, output, total, reasoning)):
            raise ValueError("invalid usage counter")
        if tokens is None or output is None:
            self.incomplete += 1
            return
        if total is not None and total != tokens + output:
            raise ValueError("inconsistent input and output")
        # Normalized Runtime output already includes reasoning. If the split
        # was not reported we can still price the complete output once.
        if reasoning is not None and reasoning > output:
            raise ValueError("reasoning exceeds output")
        if reasoning is None:
            self.reasoning = None
        elif self.reasoning is not None:
            self.reasoning += reasoning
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
        result["equivalent_input_tokens"] = None
        if self.requests and not self.incomplete:
            result["equivalent_input_tokens"] = sum(
                result[k] * tenths for k, tenths in REFERENCE_TENTHS.items()
            ) / 10
        if self.incomplete or not self.requests:
            result["reasoning"] = None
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
        # Match across page boundaries. A usage at the start of the interval
        # may belong to an earlier start. The charge still counts here.
        starts = {}
        records = {}
        duplicates = 0
        for start in range(after, through, PAGE):
            page = conn.execute(QUERY, (start, min(through, start + PAGE), PAGE))
            for topic, attempt, model, layout, retry, activation, priced, *counts in page:
                if not attempt:
                    raise ValueError("cannot reconcile missing or invalid attempt ID")
                resumed = (
                    activation is not None
                    and attempt.startswith(activation)
                    and RETRY_SUFFIX.fullmatch(attempt, len(activation)) is not None
                )
                identity = (model, layout, retry == 1 or resumed)
                if topic == "runtime/model_attempt_state":
                    if starts.setdefault(attempt, identity) != identity:
                        raise ValueError("inconsistent attempt start")
                    continue
                record = (identity, priced, tuple(counts))
                if attempt in records:
                    if records[attempt] != record:
                        raise ValueError("conflicting usage for the same attempt")
                    duplicates += 1
                else:
                    records[attempt] = record

        overall, metered, retries = Usage(), Usage(), Usage()
        models, layouts = defaultdict(Usage), defaultdict(Usage)
        without_charge = 0

        def add(identity, counts):
            model, layout, retry = identity
            overall.record(*counts)
            models[model].record(*counts)
            layouts[layout].record(*counts)
            if retry:
                retries.record(*counts)

        for attempt, (identity, priced, counts) in records.items():
            if attempt in starts:
                model, layout, retry = starts[attempt]
                if model != identity[0]:
                    raise ValueError("model changed within a single physical attempt")
                # Some usage receipts lack a shadow view. Keep the attributes
                # observed at admission without adding another physical call.
                if identity[1] != "unknown":
                    layout = identity[1]
                identity = (model, layout, retry or identity[2])
            metered.record(*counts)
            without_charge += int(not priced)
            add(identity, counts)
        missing = starts.keys() - records.keys()
        for attempt in missing:
            add(starts[attempt], (None,) * 7)

        return {
            "after": after,
            "through": through,
            "reference_cost": {
                "unit": "input-token-equivalent",
                "version": "prefix-cache-equivalent-v1",
                "weights": {k: v / 10 for k, v in REFERENCE_TENTHS.items()},
            },
            "overall": overall.report(),
            "metered_only": metered.report(),
            "coverage": {
                "starts_without_usage": len(missing),
                "usage_without_start": len(records.keys() - starts.keys()),
                "duplicate_usage": duplicates,
                "usage_without_charge": without_charge,
            },
            "models": {model: row.report() for model, row in sorted(models.items())},
            "layouts": {layout: row.report() for layout, row in sorted(layouts.items())},
            "retries": retries.report(),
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
