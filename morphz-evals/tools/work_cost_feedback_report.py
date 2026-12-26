"""Offline comparison of the three cache signals. Requires the original D controls."""

import argparse
import json
from pathlib import Path

from work_cost import RATES, aggregate, require
from work_cost_autonomy_report import (
    groups,
    score,
    validate_matrix,
)
from work_cost_autonomy_report import validate as validate_original
from work_cost_feedback import ARMS, CACHE_WORD

ORIGINAL = (
    Path(__file__).resolve().parents[2]
    / "docs/architecture/long_term_maintenance_stage3.json"
)


def rolling_signal(arm, previous, row):
    sample = previous[-5:]
    reason = next(
        (
            r["reason"]
            for r in reversed(previous)
            if r["seed"] and r["reason"] not in (None, "initial")
        ),
        None,
    )
    expected = None
    if sample and arm in ("E", "F"):
        count = sum(r["input"] for r in sample)
        hits = sum(r["cached"] for r in sample)
        require(count > 0, "scripted usage in feedback")
        expected = f"(cache (recent-hit-rate {hits / count:.2%})"
        if arm == "F" and reason:
            expected += f" (last-seed-rebuild {reason})"
        expected += ")"
    return expected


def check_signals(study, signal=rolling_signal):
    """Reconstruct what was knowable BEFORE each request from the published ledger."""
    previous = []
    arm = study["arm"]
    for turn in study["turns"]:
        for row in turn["rows"]:
            expected = signal(arm, previous, row)
            require(row["feedback"] == expected, "unexpected cache signal")
            require(
                (row["before_feedback"] != row["sent"]) == bool(expected),
                "signal not applied",
            )
            require(row["input"] > 0, "scripted intake in paid usage")
            require(not row["has_reason"] or row["ops"], "uncommitted reason")
            require(
                not row["mentions_cache"]
                or (row["has_reason"] and CACHE_WORD.search(row["excerpt"])),
                "missing cache evidence",
            )
            require(
                not turn["correct"] or not row.get("answer_mismatch"), "answer mismatch"
            )
            previous.append(row)
        needs_read = study["scenario"] == "join" and turn["task"].startswith("wave")
        passed = (
            turn["delivered"] == 1
            and not any(r.get("answer_mismatch") for r in turn["rows"])
            and (not needs_read or turn["pages"].get("reads", 0) > 0)
        )
        require(passed == turn["correct"], "inconsistent answer or read result")


def validate(studies):
    prior = json.loads(ORIGINAL.read_text())
    validate_original(prior)
    validate_controls(studies, ARMS, "maintenance-feedback-v1", prior, rolling_signal)


def validate_controls(studies, arms, name, prior, signal, *, check_stop=None):
    """All interventions share a fixed maintenance policy and task envelope."""
    validate_matrix(studies, {a: "D" for a in arms}, check_stop=check_stop)
    originals = {(d["model"], d["scenario"]): d for d in prior if d["arm"] == "D"}
    old = {r["receipt"] for d in prior for t in d["turns"] for r in t["rows"]}
    old.update(
        w["received"]["request"]
        for d in prior
        for w in d.get("failed", {}).get("wire", [])
    )
    used = old | {r["receipt"] for d in studies for t in d["turns"] for r in t["rows"]}
    for d in studies:
        for w in d.get("failed", {}).get("wire", []):
            key = w["received"]["request"]
            require(key not in used, "duplicate capped usage")
            used.add(key)
        require(d.get("study") == name, "wrong study")
        original = originals[d["model"], d["scenario"]]
        for k in ("fixture", "binary", "version", "effort", "rates", "window"):
            require(d[k] == original[k], "unmatched original " + k)
        ref = original["turns"][0]["rows"][0]
        for t in d["turns"]:
            for r in t["rows"]:
                require(r["receipt"] not in old, "recycled measurement")
                require(
                    r["sent_system"] == ref["sent_system"]
                    and r["sent_schema"] == ref["sent_schema"],
                    "not original D",
                )
        check_signals(d, signal)


def verify_cutoff(study, signal):
    """Only a fully metered cutoff can be retained as a failed attempt.
    Its usage is provider-side only. Never synthesize missing transaction rows.
    """
    failure = study["failed"]
    wire = failure["wire"]
    require(
        failure["error_type"] == "ValueError"
        and failure["observed_requests"] == len(wire) == 10
        and failure["unverified_requests"] == 0,
        "unverified stop",
    )
    ref = study["turns"][0]["rows"][0]
    previous = [r for t in study["turns"] for r in t["rows"]]
    for w in wire:
        require(
            w["stream_complete"]
            and w["http"] == 200
            and w["model"] == study["model"]
            and w["posture"] == "work"
            and w["protected"]
            and w["sent_system"] == ref["sent_system"]
            and w["sent_schema"] == ref["sent_schema"],
            "invalid stopped request",
        )
        base, sent = w["original"], w["study_wire"]
        note = signal(study["arm"], previous, dict(w, unchanged_items=base["items"]))
        require(w["feedback"] == note, "invalid stopped signal")
        require(
            w["before_feedback"] == base["request"]
            and sent["properties"] == base["properties"]
            and base["stride"] == sent["stride"] == 1
            and len(base["prefixes"]) == base["items"] == w["items"]
            and sent["prefixes"][: base["items"]] == base["prefixes"]
            and len(sent["prefixes"]) == sent["items"]
            and sent["items"] == base["items"] + int(bool(note))
            and (sent["request"] != base["request"]) == bool(note),
            "prefix drift at stop",
        )
        previous.append(w)
    charged = aggregate(
        [dict(w, id=w["received"]["request"]) for w in wire], study["rates"]
    )["all"]
    require(
        charged
        and charged["requests"] == len(wire)
        and all(
            charged[k] == failure["known_usage"][k]
            for k in ("input", "cached", "output", "write")
        ),
        "incorrect stopped usage",
    )


def observed_cost(studies, check_stop):
    """Include completed streams from a capped turn in the actual bill only."""
    rates = RATES[studies[0]["model"]]
    require(len({(s["model"], s["arm"]) for s in studies}) == 1, "mixed bills")
    rows = []
    for s in studies:
        rows.extend(dict(r, id=r["receipt"]) for t in s["turns"] for r in t["rows"])
        if not s["complete"]:
            check_stop(s)
            rows.extend(
                dict(r, id=r["received"]["request"]) for r in s["failed"]["wire"]
            )
    return aggregate(rows, rates)["all"]


def paired(studies):
    """Keep the common completed turn prefix for all arms of a task, even if
    one answer is incorrect. Excluded charges stay in the observed bill."""
    limits = {}
    for s in studies:
        k = s["model"], s["scenario"]
        limits[k] = min(limits.get(k, len(s["turns"])), len(s["turns"]))
    return [
        {**s, "turns": s["turns"][: limits[s["model"], s["scenario"]]]} for s in studies
    ]


def metrics(studies):
    counts, bill, tail = score(studies)
    require(
        len({d["model"] for d in studies}) == len({d["arm"] for d in studies}) == 1,
        "mixed arms or models",
    )
    counts["recall"] = counts["recalls"] + counts["calls"]
    counts["exact_after"] = counts["reread"] + counts["same_range_after_removal"]
    for d in studies:
        previous = None
        for t in d["turns"]:
            for r in t["rows"]:
                # Secondary descriptive comparison. A retirement is a choice
                # made after the preceding request reports a retired seed.
                if (
                    previous
                    and previous["seed"]
                    and previous["reason"] == "retired"
                    and not r["space"]
                    and not r["emergency"]
                ):
                    counts["after_retired"] += 1
                    counts["retire_again"] += bool(r["ops"].get("retire"))
                previous = r
                shown = r["feedback"] or ""
                counts["rate"] += shown.startswith("(cache (recent-hit-rate ")
                counts["explanation"] += "last-seed-rebuild" in shown
                if r["emergency"]:
                    counts["urgent_rate"] += shown.startswith(
                        "(cache (recent-hit-rate "
                    )
                    counts["urgent_explanation"] += "last-seed-rebuild" in shown
                counts["reasons"] += r["has_reason"]
                counts["mentions"] += r["mentions_cache"]
                counts["retire_requests"] += bool(r["ops"].get("retire"))
                counts["seed_after_initial"] += bool(
                    r["seed"] and r["reason"] != "initial"
                )
                counts["without_estimate"] += not r["space"]
    return counts, bill, tail


def report(studies):
    validate(studies)
    print(
        "model scenario arm correct requests rate-shown cause-shown "
        "urgent-with-cause/rate/total tx retire-no-estimate retired-rebuilds "
        "recall same-page-after-removal retire-again/after-retired mentions/reasons "
        "input cached output hit% cost after-first-hit% after-first-cost"
    )
    for key, tasks in groups(studies):
        c, b, t = metrics(tasks)
        print(
            *key,
            f"{c['correct']}/{c['turns']}",
            b["requests"],
            c["rate"],
            c["explanation"],
            f"{c['urgent_explanation']}/{c['urgent_rate']}/{c['urgent']}",
            c["commits"],
            c["retire_without_estimate"],
            c["rebase_retired"],
            c["recall"],
            c["exact_after"],
            f"{c['retire_again']}/{c['after_retired']}",
            f"{c['mentions']}/{c['reasons']}",
            b["input"],
            b["cached"],
            b["output"],
            f"{b['hit']:.2%}",
            f"{b['cost']:.2f}",
            f"{t['hit']:.2%}",
            f"{t['cost']:.2f}",
        )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("data", type=Path)
    report(json.loads(p.parse_args().data.read_text()))
