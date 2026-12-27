"""Recover historical prefix bounds, never interpolate missing sampled positions."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

from .tool_inventory import indexed
from .usage_events import signature


def bounds(a, b):
    if a is None or b is None:
        return None, None
    def samples(r):
        n, step = r["items"], r["stride"]
        assert step > 0 and len(r["prefixes"]) == (n+step-1)//step
        return {min(n, i*step): value for i,value in enumerate(r["prefixes"], 1)}
    x, y = samples(a), samples(b)
    lo, hi = 0, min(a["items"], b["items"])
    for i in sorted(x.keys() & y.keys()):
        if x[i] != y[i]:
            hi = i-1
            break
        lo = i
    return lo, hi


def export(root, tag):
    file = root/"trials"/tag/"agent"/"morphz.db"
    with (root/"receipts"/(tag+".jsonl")).open() as src:
        rows = sorted(map(json.loads, src),key=lambda r:r["t"])
    available, phases = {}, {}
    with closing(sqlite3.connect(file.resolve().as_uri()+"?mode=ro", uri=True)) as db:
        fields = "json_extract(payload,'$.attempt_id'),json_extract(payload,'$.phase')"
        for attempt, phase in indexed(db, "runtime/model_attempt_state", fields):
            if phase:
                assert attempt not in phases or phases[attempt] == phase
                phases[attempt] = phase
        fields = "json_extract(payload,'$.attempt_id'),json_extract(payload,'$.cache_wire')"
        for attempt, payload in indexed(db, "runtime/model_usage", fields):
            if not payload:
                continue
            obj = json.loads(payload)
            assert obj["request"] not in available
            obj["phase"] = phases.get(attempt)
            available[obj["request"]] = obj
    last, series = None, []
    for i, row in enumerate(rows,1):
        current = available.get(signature({"digest":row["sha"]}))
        lo, hi = bounds(last, current)
        series.append(dict(ordinal=i, digest=row["sha"], lower=lo, upper=hi,
                      full_previous=None if lo is None or lo < last["items"] <= hi else lo == last["items"],
                      phase=current.get("phase") if current else None,
                      items=current["items"] if current else None,
                      properties=current["properties"] if current else None,
                      cohort=current["key"] if current else None,
                      attribution=bool((row.get("usage") or {}).get("attribution"))))
        last = current
    return series


if __name__ == "__main__":
    n = int(sys.argv[1])
    assert n in (11,18,13,17)
    historical = len(sys.argv) == 3 and sys.argv[2]=="historical"
    root = Path("../run-b613") if historical else Path(".")
    tag = f"{'p1' if historical else 'd'}-{n}-morphz"
    print(json.dumps(export(root,tag),separators=(",",":")))
