"""Recompute from the redacted physical requests. No model access."""

import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path

from work_cost import RATES, WINDOW, aggregate, require

STUDY_MODELS = ("gpt-6.3-astra", "deepseek-flash")
ARMS = "ABCD"
SCENARIOS = ("audit", "MIM", "IMI", "join")


def validate(studies):
    policies, schemas = validate_matrix(studies, {a: a for a in ARMS})
    for m in STUDY_MODELS:
        require(
            len({policies[m, k] for k in "ACD"}) == 3
            and schemas[m, True] != schemas[m, False],
            "missing contrast",
        )


def turn_labels(scenario):
    return (
        [f"audit-{i}" for i in range(1, 14)]
        if scenario == "audit"
        else ["wave-1", "wave-2", "wave-3", "correction"]
    ) + ["cross"]


def validate_matrix(studies, base_arms, *, check_stop=None):
    """Validate the paired tasks and the original prompt policy under each variant."""
    expected = {(m, s, a) for m in STUDY_MODELS for s in SCENARIOS for a in base_arms}
    versions, sources, sent = set(), set(), set()
    fixtures, policies, schemas = {}, {}, {}
    for d in studies:
        key = m, s, variant = d["model"], d["scenario"], d["arm"]
        require(key in expected, "duplicate or unknown arm")
        expected.remove(key)
        a = base_arms[variant]
        require(d["live"], "unfinished")
        if d["complete"]:
            require(not d.get("failed"), "unfinished")
        else:
            require(check_stop is not None and d.get("failed"), "unfinished")
            check_stop(d)

        require(
            d["window"] == WINDOW
            and d["effort"] == "high"
            and tuple(d["rates"]) == RATES[m],
            "wrong model envelope",
        )
        versions.add((d["version"], d["binary"]))
        require(
            fixtures.setdefault(s, d["fixture"]) == d["fixture"], "different inputs"
        )
        labels = turn_labels(s)
        if not d["complete"]:
            n = len(d["turns"])
            require(
                0 < n < len(labels) and labels[n] == d["failed"]["label"],
                "wrong stopping point",
            )
            labels = labels[:n]
        require([t["task"] for t in d["turns"]] == labels, "missing turn")
        for index, t in enumerate(d["turns"]):
            require(
                t["rows"]
                and type(t["correct"]) is bool
                and (not t["correct"] or t["delivered"] == 1),
                "invalid delivery",
            )
            if t["task"].startswith("wave"):
                pages = t["pages"]
                require(
                    pages["delivered"] == 4 and pages.get("cleared", 0) <= 4,
                    "incorrect intake",
                )
                require(
                    0
                    <= pages.get("same_range_after_removal", 0)
                    <= pages.get("after_removal", 0)
                    <= pages.get("same_source", 0)
                    <= pages.get("calls", 0),
                    "bad reread counts",
                )
                first = t["rows"][0]
                pattern = "MIM" if s == "join" else s
                copies = 2 if pattern[index] == "M" else 1
                require(
                    first["originals"] == 4 and first["codes"] == [copies] * 4,
                    "initial evidence missing or duplicated",
                )
                if s == "join" and t["correct"]:
                    require(pages.get("reads", 0) > 0, "missing read")
            for r in t["rows"]:
                require(
                    r["receipt"] not in sources and r["sent"] not in sent,
                    "duplicate request",
                )
                sources.add(r["receipt"])
                sent.add(r["sent"])
                changed = a in "CD" or (a == "B" and r["emergency"])
                require(
                    changed == r["changed"] == (r["receipt"] != r["sent"]),
                    "wrong intervention",
                )
                require(r["protected"], "missing protected marker")
                sys = "A" if a == "B" else a
                tool = a in "CD"
                require(
                    policies.setdefault((m, sys), r["sent_system"]) == r["sent_system"],
                    "system drift",
                )
                require(
                    schemas.setdefault((m, tool), r["sent_schema"]) == r["sent_schema"],
                    "tools drift",
                )
                require(
                    sum(r["removed"].values()) == r["ops"].get("retire", 0),
                    "invalid retirement",
                )
                if s != "audit" and t["task"].startswith("wave"):
                    require(
                        len(r["codes"]) == 4 and 0 <= r["originals"] <= 4,
                        "missing visibility check",
                    )
    require(not expected and len(versions) == 1, "unpaired studies")
    return policies, schemas


def score(studies):
    rows = []
    counts = Counter()
    for s in studies:
        for t in s["turns"]:
            counts["turns"] += 1
            counts["correct"] += int(t["correct"])
            counts["answers"] += t["delivered"]
            counts.update(t["pages"])
            for r in t["rows"]:
                rows.append({**r, "id": r["receipt"]})
                counts["urgent"] += r["emergency"]
                counts["commits"] += bool(r["ops"])
                counts["urgent_tx"] += r["emergency"] and bool(r["ops"])
                counts["rebase_retired"] += r.get("reason") == "retired" and bool(
                    r.get("seed")
                )
                if r["ops"].get("retire", 0) and not r["space"]:
                    counts["retire_without_estimate"] += 1
                counts["retired"] += r["ops"].get("retire", 0)
                counts["frame_edits"] += sum(
                    r["ops"].get(k, 0) for k in ("derive", "revise", "create")
                )
    rates = RATES[studies[0]["model"]]
    require(all(RATES[d["model"]] == rates for d in studies), "cross-model cost")
    bill = aggregate(rows, rates)["all"]
    require(bill["requests"] == len(rows), "unaccounted request")
    # Remove exactly one physical request from EACH independent task.
    tails = [
        dict(id=r["receipt"], **r)
        for d in studies
        for r in [r for t in d["turns"] for r in t["rows"]][1:]
    ]
    return counts, bill, aggregate(tails, rates)["all"]


def groups(studies):
    grouped = defaultdict(list)
    for d in studies:
        model = d["model"]
        scenario = d["scenario"]
        arm = d["arm"]
        grouped[model, scenario, arm].append(d)
        grouped[model, "all", arm].append(d)
        if scenario in ("MIM", "IMI"):
            grouped[model, "mirrors", arm].append(d)
    return sorted(grouped.items())


def report(studies):
    validate(studies)
    print(
        "model scenario arm answers requests urgent/committed tx recalled reread-after-removal retired-seeds retire-no-estimate input cached output hit% cost after-first"
    )
    for k, items in groups(studies):
        c, b, t = score(items)
        print(
            *k,
            f"{c['correct']}/{c['turns']}",
            b["requests"],
            f"{c['urgent']}/{c['urgent_tx']}",
            c["commits"],
            c["recalls"] + c["calls"],
            c["reread"] + c["same_range_after_removal"],
            c["rebase_retired"],
            c["retire_without_estimate"],
            b["input"],
            b["cached"],
            b["output"],
            f"{b['hit']:.2%}",
            f"{b['cost']:.2f}",
            f"{t['cost']:.2f}",
        )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("data", type=Path)
    report(json.loads(p.parse_args().data.read_text()))
