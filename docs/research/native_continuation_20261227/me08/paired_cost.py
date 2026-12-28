"""Offline cost attribution for the round-two ledger. No model calls.

Run with the file path to round2-me08.json. The default requires final data.
The ratio resamples whole pairs, never per-request hit rates or per-task ratios.
"""

import argparse
import json
import math
import random
from pathlib import Path

SIDES = ("morphz", "codex")
FIELDS = ("count", "input", "cached", "uncached", "output")
SEED, DRAWS = 20261226, 10_000


def units(usage):
    # Use twentieths of a weighted token to avoid rounding before aggregation.
    return usage["input"] + 19 * usage["uncached"] + 100 * usage["output"]


def read_usage(block):
    usage = block["known"]
    if block["unknown"] or block["requests"] != usage["count"]:
        raise ValueError("Missing usage cannot be valued at zero")
    if any(type(usage[k]) is not int or usage[k] < 0 for k in FIELDS):
        raise ValueError("Invalid token count")
    if usage["input"] != usage["cached"] + usage["uncached"]:
        raise ValueError("Input mismatch")
    if not math.isclose(usage["weighted"], units(usage) / 20, rel_tol=0, abs_tol=1e-5):
        raise ValueError("Weight mismatch")
    return usage


def interval(pairs):
    rng = random.Random(SEED)
    ratios = []
    for _ in range(DRAWS):
        x, y = zip(*rng.choices(pairs, k=len(pairs)))
        ratios.append(sum(x) / sum(y))
    ratios.sort()
    return [ratios[int(p * DRAWS)] for p in (.025, .975)]


def summary(rows):
    if not rows:
        raise ValueError("No comparable pairs")
    scores = [sum(int(r[s]["score"]) for r in rows) for s in SIDES]
    full = [tuple(read_usage(r[s]["usage"]) for s in SIDES) for r in rows]
    costs = [(units(x), units(y)) for x, y in full]
    if any(min(a, b) <= 0 for a, b in costs):
        raise ValueError("Expected a metered response in each agent run")
    totals = [{k: sum(p[i][k] for p in full) for k in FIELDS} for i in (0, 1)]
    x, y = totals
    if not x["input"] or not y["input"]:
        raise ValueError("Missing input tokens")
    a, b = units(x), units(y)
    # Start by valuing all input at the cache read rate. Add the miss premium once.
    parts = [x["input"] - y["input"], 19 * (x["uncached"] - y["uncached"]),
             100 * (x["output"] - y["output"])]
    if sum(parts) != a - b:
        raise ValueError("Cost attribution mismatch")
    after = [sum(units(read_usage(r[s]["ex_first"])) for r in rows) for s in SIDES]
    return dict(
        pairs=len(rows), passed=scores, totals=totals,
        weighted=[a / 20, b / 20], ratio=a / b, bootstrap95=interval(costs),
        ex_first_ratio=after[0] / after[1] if after[1] else None,
        per_pass_ratio=(a * scores[1]) / (b * scores[0]) if min(scores) else None,
        hits=[t["cached"] / t["input"] for t in totals],
        gap=[v / 20 for v in parts],
        # A value above one is evidence that even perfect caching is insufficient.
        equal_cost_hit=(20 * x["input"] + 100 * x["output"] - b) / (19 * x["input"]),
        fewer_misses_needed=(a - b) / 19,
    )


def compare(ledger, partial=False):
    if not partial and not ledger["complete"]:
        raise ValueError("Unfinished ledger, use --partial for monitoring")
    data = {}
    for key in ("formal", "continuation"):
        block = ledger[key]
        ranks = block["ranks"]
        if len(set(ranks)) != len(ranks):
            raise ValueError("Duplicate task")
        rows = []
        for rank in sorted(ranks):
            row = ledger["tasks"][str(rank)]
            if not all(row.get(s) for s in SIDES):
                if partial:
                    continue
                raise ValueError("Missing arm")
            if not all(row[s]["valid"] for s in SIDES):
                continue
            if any(row[s]["score"] not in (0, 1) for s in SIDES):
                raise ValueError("Expected a binary grade")
            rows.append(dict(row, rank=rank))
        z = summary(rows)
        if z["pairs"] != block["statistics"]["pairs"] or z["passed"] != block["statistics"]["passed"]:
            raise ValueError("Grade totals disagree")
        for i, side in enumerate(SIDES):
            total = read_usage(block["pair_cost"][side])
            if any(total[k] != z["totals"][i][k] for k in FIELDS):
                raise ValueError("Ledger totals disagree")
        data[key] = z
        if key == "continuation":
            for name, subset in (
                ("without_sse_51", [r for r in rows if r["rank"] != 51]),
                ("both_pass", [r for r in rows if all(r[s]["score"] for s in SIDES)]),
                ("no_reruns", [r for r in rows if all(r[s]["label"].startswith("p1-") for s in SIDES)]),
            ):
                if subset:
                    data[name] = summary(subset)
    return data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("--partial", action="store_true")
    args = parser.parse_args()
    print(json.dumps(compare(json.loads(args.ledger.read_text()), args.partial), indent=2))
