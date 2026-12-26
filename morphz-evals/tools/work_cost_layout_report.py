"""Recompute the stage-five paired results from redacted receipts, offline."""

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
from work_cost_feedback_report import validate as validate_prior
from work_cost_layout import ARMS, fact

PREVIOUS = ORIGINAL.with_name("long_term_maintenance_stage4.json")


def layout_signal(arm, previous, row):
    layout = row["layout"]
    blocks = layout["blocks"]
    names = [name for name, *_ in blocks]
    require(names[:2] == ["system", "protocol+profile"], "bad start")
    require(
        names.count("inbox") == names.count("mind") == 1,
        "duplicated or missing section",
    )
    require("seed-state" in names and layout["tool_json"] > 0, "incomplete layout")
    end = 0
    for name, first, last, size in blocks:
        require(
            name
            in {
                "system",
                "protocol+profile",
                "inbox",
                "mind",
                "seed-state",
                "other",
                "delta-history",
                "status",
            },
            "unexpected label",
        )
        require(
            size > 0
            and max(1, end) <= first <= end + 1
            and first <= last <= layout["items"],
            "invalid message span",
        )
        end = last
    require(
        end == layout["items"] == row["unchanged_items"],
        "layout does not cover the input",
    )
    require(
        row["note_tokens"] > 0 if arm == "G" else row["note_tokens"] == 0,
        "incorrect note exposure",
    )
    return fact(layout) if arm == "G" else None


def verify_limit(study):
    require(study["scenario"] == "audit", "unverified stop")
    verify_cutoff(study, layout_signal)


def budget(studies):
    return observed_cost(studies, verify_limit)


def validate(studies):
    prior = json.loads(PREVIOUS.read_text())
    validate_prior(prior)
    validate_controls(
        studies,
        ARMS,
        "maintenance-layout-v1",
        prior,
        layout_signal,
        check_stop=verify_limit,
    )
    versions = {d["tiktoken"] for d in studies}
    require(len(versions) == 1 and all(versions), "tokenizer changed")


def report(studies):
    validate(studies)
    print("OBSERVED (all known spend including failed turns)")
    print(
        "model scenario arm correct/planned completed capped-at requests input cached output hit% cost"
    )
    for key, group in groups(studies):
        b = budget(group)
        turns = [t for d in group for t in d["turns"]]
        planned = sum(len(turn_labels(s["scenario"])) for s in group)
        stop = next((s["failed"]["label"] for s in group if not s["complete"]), "-")
        print(
            *key,
            f"{sum(t['correct'] for t in turns)}/{planned}",
            len(turns),
            stop,
            b["requests"],
            b["input"],
            b["cached"],
            b["output"],
            f"{b['hit']:.2%}",
            f"{b['cost']:.2f}",
        )
    print("PAIRED (common completed turns only, not total spend)")
    print(
        "model scenario arm correct missing requests urgent tx retire-without-estimate "
        "retired-seeds retire-again/after-retired recall same-range-after-removal mentions/reasons "
        "layout-tokens input cached output hit% cost after-first-hit% after-first-cost"
    )
    for key, g in groups(paired(studies)):
        c, b, t = metrics(g)
        turns = [x for d in g for x in d["turns"]]
        print(
            *key,
            f"{c['correct']}/{c['turns']}",
            sum(x["delivered"] == 0 for x in turns),
            b["requests"],
            c["urgent"],
            c["commits"],
            c["retire_without_estimate"],
            c["rebase_retired"],
            f"{c['retire_again']}/{c['after_retired']}",
            c["recall"],
            c["exact_after"],
            f"{c['mentions']}/{c['reasons']}",
            sum(r["note_tokens"] for x in turns for r in x["rows"]),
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
