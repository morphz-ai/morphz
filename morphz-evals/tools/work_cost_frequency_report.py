"""Check the four maintenance-frequency arms and recompute their bills offline."""

import argparse
import json
from pathlib import Path

from work_cost import require
from work_cost_autonomy_report import groups, turn_labels
from work_cost_feedback_report import (
    ORIGINAL,
    metrics,
    observed_cost,
    paired,
    validate_controls,
    verify_cutoff,
)
from work_cost_frequency import ARMS, CUE, STUDY
from work_cost_layout_report import validate as validate_previous

PREVIOUS = ORIGINAL.with_name("long_term_maintenance_stage5.json")


def signal(arm, previous, row):
    """Reconstruct the rate only from strictly earlier usage in this task."""
    require(arm in ARMS, "unknown arm")
    lines = []
    if arm in ("E", "H") and previous:
        window = previous[-5:]
        tokens = sum(r["input"] for r in window)
        hits = sum(r["cached"] for r in window)
        require(tokens > 0 and 0 <= hits <= tokens, "bad feedback window")
        lines.append(f"(cache (recent-hit-rate {hits / tokens:.2%}))")
    if arm in ("H", "I"):
        lines.append(CUE)
    return "\n".join(lines) or None


def verify_limit(study):
    verify_cutoff(study, signal)


def validate(studies):
    prior = json.loads(PREVIOUS.read_text())
    validate_previous(prior)
    validate_controls(studies, ARMS, STUDY, prior, signal, check_stop=verify_limit)
    for d in studies:
        for turn in d["turns"]:
            for r in turn["rows"]:
                if "runtime_pair" in r:
                    pair = r["runtime_pair"]
                    require(
                        pair["request"] == r["receipt"]
                        and all(
                            pair[k] for k in ("key", "properties", "through_second")
                        ),
                        "unmatched pre-intervention audit",
                    )
                require(
                    r["base_items"] >= 2
                    and r["sent_items"] == r["base_items"] + int(bool(r["feedback"]))
                    and r["sent_prefix"] == r["base_prefix"]
                    and r["base_prefix"],
                    "rewritten base or extra messages",
                )


def behavior(group):
    counts, bill, tail = metrics(group)
    for study in group:
        for turn in study["turns"]:
            for r in turn["rows"]:
                counts["cue"] += CUE in (r["feedback"] or "")
                inputs = r["removed"].get("input", 0)
                counts["retired_inputs"] += inputs
                counts["input_batches"] += inputs > 0
                counts["combined"] += inputs > 1
            counts["missing"] += turn["delivered"] == 0
    return counts, bill, tail


def stable_rebuilds(study):
    """Diagnostic only: original Runtime request before any experiment edits.
    Never bridge an unobserved attempt or a task boundary.
    """
    previous = None
    for turn in study["turns"]:
        for r in turn["rows"]:
            current = r.get("runtime_pair")
            if (
                current
                and previous
                and r["seed"]
                and r["reason"] == "retired"
                and all(
                    previous[k] == current[k]
                    for k in ("key", "properties", "through_second")
                )
            ):
                yield r
            previous = current


def report(studies):
    validate(studies)
    print("OBSERVED (all metered spend, including capped turns)")
    print(
        "model scenario arm correct/planned completed capped-at requests "
        "input cached uncached output zero hit% cost"
    )
    for key, group in groups(studies):
        b = observed_cost(group, verify_limit)
        turns = [t for d in group for t in d["turns"]]
        planned = sum(len(turn_labels(d["scenario"])) for d in group)
        stops = [d["failed"]["label"] for d in group if not d["complete"]]
        print(
            *key,
            f"{sum(t['correct'] for t in turns)}/{planned}",
            len(turns),
            ",".join(stops) or "-",
            b["requests"],
            b["input"],
            b["cached"],
            b["uncached"],
            b["output"],
            b["zero"],
            f"{b['hit']:.2%}",
            f"{b['cost']:.2f}",
        )
    print(
        "AUDIT (before intervention, adjacent requests with unchanged first two items, key and properties)"
    )
    print("model arm captured/requests comparable-retired/retired cached-inputs")
    for study in studies:
        if study["scenario"] != "audit":
            continue
        rows = [r for turn in study["turns"] for r in turn["rows"]]
        hits = [r["cached"] for r in stable_rebuilds(study)]
        retired = sum(bool(r["seed"]) and r["reason"] == "retired" for r in rows)
        captured = sum("runtime_pair" in r for r in rows)
        print(
            study["model"],
            study["arm"],
            f"{captured}/{len(rows)}",
            f"{len(hits)}/{retired}",
            ",".join(map(str, hits)) or "-",
        )
    print(
        "PAIRED (common completed turn prefix of all four arms, including wrong answers)"
    )
    print(
        "model scenario arm correct missing requests cue rate urgent tx retirements "
        "retired-seeds repeats/opportunities recalls same-page-after-removal "
        "mentions/reasons combined/batches retired-inputs hit% cost after-first-hit% after-first-cost"
    )
    for key, group in groups(paired(studies)):
        c, b, t = behavior(group)
        print(
            *key,
            f"{c['correct']}/{c['turns']}",
            c["missing"],
            b["requests"],
            c["cue"],
            c["rate"],
            c["urgent"],
            c["commits"],
            c["retire_requests"],
            c["rebase_retired"],
            f"{c['retire_again']}/{c['after_retired']}",
            c["recall"],
            c["exact_after"],
            f"{c['mentions']}/{c['reasons']}",
            f"{c['combined']}/{c['input_batches']}",
            c["retired_inputs"],
            f"{b['hit']:.2%}",
            f"{b['cost']:.2f}",
            f"{t['hit']:.2%}",
            f"{t['cost']:.2f}",
        )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("data", type=Path)
    report(json.loads(p.parse_args().data.read_text()))
