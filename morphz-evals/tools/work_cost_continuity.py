"""Compare cumulative Responses item fingerprints without reading prompt text.

The SQLite mode compares explicitly selected usage events in completion order.
The study mode compares every send at the independent HTTP receiver in order.
Neither observes intermediate proxy rewrites or provider cache contents.
"""

import argparse
import itertools
import json
import sqlite3
from collections import Counter
from contextlib import closing
from pathlib import Path


def checkpoints(proof):
    if not isinstance(proof, dict) or proof.get("stage") != "runtime_responses":
        return None
    n, stride, tags = (proof.get(k) for k in ("items", "stride", "prefixes"))
    if (
        proof.get("version") != 1
        or type(n) is not int
        or n < 1
        or type(stride) is not int
        or stride <= 0
        or stride & (stride - 1)
        or not isinstance(tags, list)
        or not 0 < len(tags) <= 128
        or len(tags) != (n + stride - 1) // stride
        or not all(
            isinstance(t, str) and len(t) == 22
            for t in tags + [proof.get("key"), proof.get("properties")]
        )
    ):
        return None
    return {min(i * stride, n): t for i, t in enumerate(tags, 1)}


def compare(a, b):
    x, y = a.get("cache_wire"), b.get("cache_wire")
    left, right = checkpoints(x), checkpoints(y)
    old, new = a.get("cached"), b.get("cached")
    inputs = [a.get("input"), b.get("input")]
    counts = all(type(n) is int and n >= 0 for n in inputs + [old, new])
    result = {
        "pair": [a["index"], b["index"]],
        "input": inputs,
        "cached": [old, new],
        "same_route": (
            a["route"] == b["route"] if a.get("route") and b.get("route") else None
        ),
        "flat_on_growth": (
            inputs[1] > inputs[0] and old == new > 0 if counts else None
        ),
        "reuse": b.get("reason") == "reuse" if b.get("reason") else None,
        "common_items": None,
    }
    if not left or not right:
        return result
    previous, current = x["items"], y["items"]
    low, high = 0, min(previous, current)
    for i in sorted(left.keys() & right.keys()):
        if left[i] != right[i]:
            high = i - 1
            break
        low = i
    result.update(
        same_key=x["key"] == y["key"],
        same_properties=x["properties"] == y["properties"],
        items=[previous, current],
        common_items=[low, high],
    )
    # In the isolated one-stream study this is a separate, exact measurement.
    if b.get("matched") is not None:
        if b["prior"] != previous or not low <= b["matched"] <= high:
            raise ValueError("prefix receipt disagrees with independent receiver")
        result["receiver_common_items"] = b["matched"]
    return result


def selected(db, seq):
    if len(seq) < 2 or sorted(set(seq)) != seq or seq[0] < 1:
        raise ValueError("give at least two increasing usage rowids")
    scope = None
    # One short read transaction for all of the bounded point lookups.
    with closing(sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)) as c:
        c.execute("BEGIN")
        for index in seq:
            row = c.execute(
                """SELECT payload->>'context_id', payload->>'session_id',
                          payload->>'principal_id', payload->>'thread_id',
                          payload->>'thread_generation', payload->>'root_turn_id',
                          payload->'model_binding', payload->>'$.usage.input_tokens',
                          payload->>'$.usage.cached_input_tokens',
                          payload->>'$.context_shadow.view.delta_reason', payload->'cache_wire'
                   FROM events WHERE rowid=? AND topic='runtime/model_usage'""",
                (index,),
            ).fetchone()
            if row is None:
                raise ValueError(f"missing model usage at {index}")
            identity = row[:6]
            if None in identity or (scope is not None and identity != scope):
                raise ValueError("missing or mismatched thread scope")
            scope = identity
            yield {
                "index": index,
                "route": json.loads(row[6] or "null"),
                "input": row[7],
                "cached": row[8],
                "reason": row[9],
                "cache_wire": json.loads(row[10] or "null"),
            }


def study_rows(data):
    if data.get("complete") is not True:
        raise ValueError("only compare completed studies")
    for turn in data["turns"]:
        for n, row in enumerate(turn["attempts"], 1):
            yield dict(row, index=f"{turn['label']}/{n}", route=data["route"])


def study(path):
    return study_rows(json.loads(path.read_text()))


def boundary(pair):
    if pair.get("same_route") is False:
        return "route_changed"
    if not pair["common_items"] or pair.get("same_route") is None:
        return "unknown"
    if not pair["same_key"]:
        return "key_changed"
    if not pair["same_properties"]:
        return "other_properties_changed"
    previous, current = pair["items"]
    low, high = pair["common_items"]
    if "receiver_common_items" in pair:
        low = high = pair["receiver_common_items"]
    if low != high:
        return "sampled_interval"
    if low == previous:
        return "strict_append" if current > previous else "identical_items"
    if low == current:
        return "shortened"
    return "last_item_changed" if low == previous - 1 else "earlier_change"


def analyze(rows):
    pairs = [compare(a, b) for a, b in itertools.pairwise(rows)]
    observations = {}
    for pair in pairs:
        pair["boundary"] = boundary(pair)
        if pair["reuse"] and pair["flat_on_growth"] is not None:
            old, new = pair["cached"]
            if pair["input"][1] > pair["input"][0] and old > 0:
                group = observations.setdefault(pair["boundary"], Counter())
                group["higher" if new > old else "lower" if new < old else "flat"] += 1
    return {
        "requests": len(rows),
        "pairs_with_receipts": sum(p["common_items"] is not None for p in pairs),
        "flat_on_growth": sum(p["flat_on_growth"] is True for p in pairs),
        "reuse_on_growth_with_prior_hits": observations,
        "pairs": pairs,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--db", type=Path)
    source.add_argument("--report", type=Path)
    parser.add_argument("--seq", type=int, nargs="+")
    args = parser.parse_args()
    if bool(args.db) != bool(args.seq):
        parser.error("--seq is required only with --db")
    rows = selected(args.db, args.seq) if args.db else study(args.report)
    print(json.dumps(analyze(list(rows)), indent=2))
