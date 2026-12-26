"""Verify the redacted A/D/D+ experiment, with the second audit scored separately."""

import argparse
import json
from pathlib import Path

from work_cost import aggregate, require
from work_cost_autonomy_report import SCENARIOS, STUDY_MODELS, validate_matrix
from work_cost_feedback_report import ORIGINAL, check_signals, observed_cost
from work_cost_frequency_report import behavior
from work_cost_protocol import BASE, CUE, STUDY

LEDGER = ORIGINAL.with_name("long_term_maintenance_stage8.json")


def suite(data, repeat=1):
    """Swap the audit to test sensitivity. Never count high pressure twice."""
    require(repeat in (1, 2), "invalid repeat")
    return [d for d in data if d["scenario"] != "audit" or d["repeat"] == repeat]


def trials(data, model, arm, scope):
    # Keep the whole bill for interrupted runs separately. The comparison
    # can only cover the common completed prefix of that model's second audit.
    if scope in ("repeat", "swap"):
        runs = [d for d in data if d["model"] == model and d["repeat"] == 2]
        require(len(runs) == len(BASE), "missing repeat")
        stop = min(len(d["turns"]) for d in runs)
        data = [
            {**d, "turns": d["turns"][:stop]} if d["repeat"] == 2 else d for d in data
        ]
    selected = [d for d in data if d["model"] == model and d["arm"] == arm]
    if scope in ("all", "swap"):
        return suite(selected, 1 if scope == "all" else 2)
    if scope == "pressure":
        return [d for d in selected if d["scenario"] != "audit"]
    if scope == "repeat":
        return [d for d in selected if d["repeat"] == 2]
    require(scope in SCENARIOS, "unknown workload")
    return [d for d in suite(selected) if d["scenario"] == scope]


def verify_request(arm, row):
    wire = row["wire"]
    require(
        wire["request"] == row["sent"]
        and wire["stride"] == 1
        and wire["items"] == len(wire["prefixes"]) == row["runtime_items"] >= 2
        and wire["properties"]
        and wire["key"],
        "missing or changed message boundaries",
    )
    cue = arm == "D+"
    require(
        (row["sent_text"] != row["base_text"]) == cue
        and (row["base_head"] != wire["prefixes"][1]) == cue
        and (row["sent"] != row["before_feedback"]) == cue
        and row["feedback"] == (CUE if cue else None),
        "incorrect Protocol change",
    )


def cutoff_rows(d):
    for w in d.get("failed", {}).get("wire", []):
        yield dict(
            w,
            receipt=w["received"]["request"],
            sent=w["study_wire"]["request"],
            wire=w["study_wire"],
            runtime_items=w["received"]["items"],
        )


def verify_limit(d):
    """A fully metered turn that hit the harness cap is spend, not a completion."""
    f = d["failed"]
    rows = list(cutoff_rows(d))
    require(
        d["repeat"] == 2
        and d["scenario"] == "audit"
        and f["error_type"] == "ValueError"
        and f["observed_requests"] == len(rows) == 10
        and f["unverified_requests"] == 0,
        "unverified stop",
    )
    ref = d["turns"][0]["rows"][0]
    for r in rows:
        verify_request(d["arm"], r)
        require(
            r["stream_complete"]
            and r["http"] == 200
            and r["model"] == d["model"]
            and r["posture"] == "work"
            and r["protected"]
            and r["wire"] == r["expected_wire"]
            and r["sent_schema"] == ref["sent_schema"]
            and r["sent_system"] == ref["sent_system"]
            and r["received"]["key"] == r["wire"]["key"]
            and r["input"] > 0,
            "invalid stopped stream",
        )
    bill = aggregate([dict(r, id=r["receipt"]) for r in rows], d["rates"])["all"]
    require(
        bill["requests"] == len(rows)
        and all(
            bill[k] == f["known_usage"][k]
            for k in ("input", "cached", "output", "write")
        ),
        "invalid cutoff bill",
    )


def validate(data):
    # Check both complete matrices, including fixture parity, delivery and
    # retrieval checks. The same pressure trials are used in each calculation.
    reference = {d["scenario"]: d["fixture"] for d in json.loads(ORIGINAL.read_text())}
    seen, raw = set(), set()
    variants, keys, envelopes = {}, {}, {}
    for d in data:
        arm = d["arm"]
        require(
            d["study"] == STUDY
            and arm in BASE
            and d["fixture"] == reference[d["scenario"]]
            and (d["repeat"] == 1 or (d["repeat"] == 2 and d["scenario"] == "audit")),
            "unexpected experiment",
        )
        check_signals(d, lambda k, *_: CUE if k == "D+" else None)
        rows = [r for t in d["turns"] for r in t["rows"]]
        rows.extend(cutoff_rows(d))
        for r in rows:
            verify_request(arm, r)
            require(
                r["sent"] not in seen and r["receipt"] not in raw,
                "reused receipt",
            )
            seen.add(r["sent"])
            raw.add(r["receipt"])
            w = r["wire"]
            m = d["model"]
            signature = (w["properties"], w["prefixes"][0])
            require(
                keys.setdefault(m, w["key"]) == w["key"]
                and envelopes.setdefault((m, BASE[arm]), signature) == signature,
                "cache key, routing, system or tools drift",
            )
            key = arm, r["base_text"]
            require(
                variants.setdefault(key, r["sent_text"]) == r["sent_text"],
                "changing cue under identical source",
            )
    first = validate_matrix(suite(data), BASE)
    second = validate_matrix(suite(data, 2), BASE, check_stop=verify_limit)
    require(first == second, "system or tools changed across repetitions")
    policies, schemas = first
    for m in STUDY_MODELS:
        require(
            policies[m, "A"] != policies[m, "D"]
            and schemas[m, True] != schemas[m, False],
            "missing ablation",
        )
    return len(seen)


def components(bill, rates):
    uncached, cached, output, writes = rates
    return (
        bill["uncached"] * uncached + bill["write"] * writes,
        bill["cached"] * cached,
        bill["output"] * output,
    )


def delta(bill, control):
    return bill["cost"] / control["cost"] - 1


def report(data):
    print("Verified requests", validate(data))
    print("Second audit: actual spend including capped requests")
    for d in data:
        if d["repeat"] == 2:
            bill = observed_cost([d], verify_limit)
            print(
                d["model"],
                d["arm"],
                "completed",
                len(d["turns"]),
                "requests",
                bill["requests"],
                "actual",
                f"{bill['cost']:.2f}",
            )
    print("Repeat and swap use the common completed audit turns per model.")
    print(
        "model scenario arm accuracy requests commits retired-rebuilds recall "
        "same-page-after-removal input hit uncached output zero cost vs-A vs-D after-first vs-A vs-D"
    )
    for m in STUDY_MODELS:
        for s in ("all", "audit", "repeat", "pressure", *SCENARIOS[1:], "swap"):
            cells = {a: behavior(trials(data, m, a, s)) for a in BASE}
            for a, (c, b, t) in cells.items():
                print(
                    m,
                    s,
                    a,
                    f"{c['correct']}/{c['turns']}",
                    b["requests"],
                    c["commits"],
                    c["rebase_retired"],
                    c["recall"],
                    c["exact_after"],
                    b["input"],
                    f"{b['hit']:.2%}",
                    b["uncached"],
                    b["output"],
                    b["zero"],
                    f"{b['cost']:.2f}",
                    *(f"{delta(b, cells[k][1]):+.2%}" for k in ("A", "D")),
                    f"{t['cost']:.2f}",
                    *(f"{delta(t, cells[k][2]):+.2%}" for k in ("A", "D")),
                )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger", type=Path, nargs="?", default=LEDGER)
    report(json.loads(parser.parse_args().ledger.read_text()))
