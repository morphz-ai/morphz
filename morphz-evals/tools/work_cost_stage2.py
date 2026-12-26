"""Recompute the maintenance follow-up from redacted counts. No network or DB."""

import argparse
import json
from collections import Counter
from itertools import pairwise
from pathlib import Path

from work_cost import RATES, WINDOW, aggregate, digest, require
from work_cost_branches import MODEL
from work_cost_capacity import catalog
from work_cost_consolidation import tasks
from work_cost_long import long_tasks
from work_cost_memory_probe import ARMS
from work_cost_readers import LOOKUPS, READERS
from work_cost_retire_contract import CANDIDATE, ORIGINAL
from work_cost_review_report import ROWS, audit

MODELS = (MODEL, "deepseek-flash")


def bill(rows, model):
    # Physical IDs have been checked before export. Only ordinals are public.
    return aggregate([dict(row, id=i) for i, row in enumerate(rows, 1)], RATES[model])[
        "all"
    ]


def describe(label, turns, model):
    rows = [r for t in turns for r in t["rows"]]
    total = bill(rows, model)
    print(
        label,
        f"{sum(t['correct'] for t in turns)}/{len(turns)}",
        total["requests"],
        total["input"],
        total["uncached"],
        total["output"],
        f"{total['hit']:.2%}",
        f"{total['cost']:.2f}",
    )
    return total


def check_pages(log, rec):
    counts, pages = log["counts"], rec["pages"]
    require(
        all(
            log["sample"][key] == rec[key]
            for key in ("from_utc", "to_utc", "model", "effort", "window")
        ),
        "unpaired windows",
    )
    require(
        sum(log["zero_step_boundary_work"].values())
        == sum(group["no_work"] for group in log["closed"].values()),
        "missing boundary",
    )
    total = rec["all"]
    require(
        total["requests"]
        == counts["requests"]
        == sum(g["requests"] for g in rec["groups"].values())
        and total["input"] == counts["total_input"]
        and total["cached"] == counts["cached"],
        "usage mismatch",
    )
    require(
        sum(rec["delta_reasons"].values()) == total["requests"]
        and rec["delta_reasons"].get("mind_receipt_missing", 0)
        == (rec["missing_receipt_usage"] or {}).get("requests", 0),
        "reason count mismatch",
    )
    for stat in (total, rec["involved"], rec["missing_receipt_usage"]):
        if not stat:
            continue
        calculated = bill([stat], rec["model"])
        require(
            all(stat[k] == calculated[k] for k in ("uncached", "hit", "cost"))
            and 0 < stat["requests"] <= total["requests"],
            "invalid spend",
        )
    repeat = pages.get("after_retire", 0)
    require(
        0
        <= pages.get("with_prior_hint", 0)
        <= repeat
        <= pages.get("exact_repeat", 0)
        <= pages.get("successful", 0),
        "bad repeat count",
    )
    captured = 0
    for cohort in rec["opportunities"].values():
        x = Counter(cohort)
        require(
            0
            <= x["at_first_check"]
            <= x["removed_then_recalled"]
            <= x["removed"]
            <= x["available_by_order"]
            <= x["page_checks"],
            "invalid look-back",
        )
        captured += x["removed_then_recalled"]
    require(captured <= pages.get("same_reader", 0) <= repeat, "double count")
    ranks = [Counter(r) for r in rec["recent"].values()]
    require(
        all(
            0 <= r["removed_then_recalled"] <= r["removed"] <= r["checks"]
            for r in ranks
        )
        and sum(r["removed_then_recalled"] for r in ranks) <= captured
        and sum(r["checks"] for r in ranks)
        <= sum(x.get("page_checks", 0) for x in rec["opportunities"].values()),
        "invalid recency simulation",
    )


def check_run(run, binary, schemas):
    model = run["model"]
    require(
        run["live"]
        and run["complete"]
        and run["binary"] == binary
        and run["effort"] == "high"
        and run["window"] == WINDOW
        and run["rates"] == list(RATES[model]),
        "conditions changed",
    )
    rows = []
    for t in run["turns"]:
        require(t["rows"] and type(t["correct"]) is bool, "absent turn")
        changes = Counter()
        for r in t["rows"]:
            require(
                schemas.setdefault(model, r["schema"]) == r["schema"], "tools changed"
            )
            if "tx" in r:
                require(
                    r["tx"].get("retire", 0) == sum(r["targets"].values()),
                    "unmatched target",
                )
                changes.update(r["tx"])
            rows.append(r)
        if "ops" in t and "tx" in t["rows"][0]:
            require(changes == t["ops"], "operations changed")
    require(run["total"] == bill(rows, model), "wrong total")


def readers(runs, model):
    work = long_tasks()[:13]
    fixture = digest([work, list(LOOKUPS.items()), [catalog(i) for i in range(18)]])
    expected = [t[0] for t in work] + ["cross"]
    light = [f"lookup-{n}" for n in LOOKUPS] + ["follow"]
    require(
        Counter(r.get("reverse", False) for r in runs) == {False: 1, True: 1},
        "missing order",
    )
    lanes = {k: [] for k in READERS}
    for r in runs:
        require(r["fixture"] == fixture, "reader dataset")
        audit_turns = [t for t in r["turns"] if t["role"] == "audit"]
        require(
            [t["label"] for t in audit_turns] == expected and len(r["turns"]) == 24,
            "missing audit",
        )
        describe(f"{model} audit reverse={r.get('reverse', False)}", audit_turns, model)
        first = READERS[-1] if r.get("reverse") else READERS[0]
        require(r["turns"][0]["role"] == first, "wrong order")
        for k in READERS:
            tasks = [t for t in r["turns"] if t["role"] == k]
            require([t["label"] for t in tasks] == light, "missing reader")
            for t in tasks:
                narrow = k == "selected" and t["label"] != "follow"
                require(
                    t["selected"] == narrow
                    and all(
                        row["protected"]
                        and (row["frames"] == 3 if narrow else row["frames"] >= 522)
                        for row in t["rows"]
                    ),
                    "bad scope or protected frame",
                )
            lanes[k].append(tasks)
    for part, section in (
        ("all", slice(None)),
        ("lookup", slice(-1)),
        ("later-lookup", slice(1, -1)),
        ("unscoped-follow", slice(-1, None)),
        ("drop-first", slice(1, None)),
    ):
        for name, series in lanes.items():
            describe(
                f"{model} {part} {name}",
                [t for group in series for t in group[section]],
                model,
            )


def contracts(runs, model):
    require(
        Counter(r["candidate"] for r in runs) == {False: 1, True: 1},
        "missing treatment",
    )
    expected = [t[0] for t in long_tasks()[3:13]] + ["cross", "explicit"]
    for r in runs:
        variant = r["candidate"]
        require(
            r["verified_seed"]
            and r["contract"] == digest(CANDIDATE if variant else ORIGINAL)
            and [t["label"] for t in r["turns"]] == expected,
            "invalid continuation",
        )
        turns = r["turns"]
        rows = [x for t in turns for x in t["rows"]]
        optional = [x for t in turns[:-1] for x in t["rows"] if x["tx"].get("retire")]
        require(
            sum(x["targets"].get("input", 0) for x in turns[-1]["rows"]) == 1,
            "missing removal",
        )
        describe(f"{model} candidate={variant}", turns, model)
        print(
            "  after first",
            bill(rows[1:], model)["cost"],
            "retirement commits",
            dict(Counter(x["pressure"] for x in optional)),
            "rebuilds after first",
            sum(x["reason"] == "retired" for x in rows[1:]),
        )


def prior_prefix(pair):
    # Historical B interrupted at the next send. Compare only settled turns.
    require(
        len(pair) == 2
        and [x["complete"] for x in pair] == [False, True]
        and len({(x["fixture"], x["binary"]) for x in pair}) == 1,
        "unmatched prefix",
    )
    for r in pair:
        turns = r["turns"]
        require(
            r["arm"] == "B"
            and r["model"] == MODEL
            and r["rates"] == list(RATES[MODEL])
            and [t["label"] for t in turns] == [q[0] for q in tasks(37)[:32]],
            "wrong prefix",
        )
        require(
            describe("historical B", turns, MODEL) == r["total"], "unbalanced prefix"
        )
        normal = [
            t
            for t in turns
            if t["ops"].get("retire")
            and all(x["pressure"] == "normal" for x in t["rows"])
        ]
        print(
            "  normal removals",
            len(normal),
            "exact pairs",
            sum(t["ops"] == {"derive": 1, "retire": 1} for t in normal),
        )


def check_traces(data):
    # The two short traces were captured only up to the recorded batch.
    for trace in data["trace_prefix"]:
        (run,) = [
            r
            for r in data["readers"]
            if r["model"] == trace["model"] and r.get("reverse")
        ]
        turns = [t for t in run["turns"] if t["role"] == "audit"]
        for i, item in enumerate(trace["turns"], 1):
            rows = turns[i - 1]["rows"]
            require(
                i == item["batch"]
                and all(0 < k < i for k in item["retired_batches"])
                and all(0 < k <= i for k in item["source_batches"])
                and len(item["retired_batches"])
                == sum(x["targets"].get("input", 0) for x in rows)
                and (not item["protected_root_rejection"] or len(rows) > 1),
                "trace does not match reader outcome",
            )


def costs(data, runs):
    # Distinct from arm totals. Include diagnostic probes, discarded pilots
    # and known charges from partial runs, but never add historical rows.
    totals = [
        *runs,
        *data["readers"],
        *data["contracts"],
        *data["excluded"]["misbound_history"],
    ]
    for model in MODELS:
        charges = [x["total"] for x in totals if x["model"] == model]
        unknown = 0
        if model == MODEL:
            for rows in data["probes"].values():
                charges.append(bill(rows, model))
            for item in data["interruptions"]:
                for row in item["wire"]:
                    if len(row) == 1:
                        unknown += 1
                    else:
                        charges.append(
                            dict(
                                zip(
                                    ("http", "input", "cached", "output", "write"),
                                    row,
                                    strict=True,
                                )
                            )
                        )
        else:
            charges.append({**data["excluded"]["flash_route_check"], "write": 0})
        result = bill(charges, model)
        print(
            model,
            "known requests",
            sum(x.get("requests", 1) for x in charges),
            "unknown",
            unknown,
            "known cost",
            round(result["cost"], 2),
        )


def check_peer_edits(pair):
    mixed = {"create+remove", "derive+remove"}
    hidden = mixed | {"create", "derive", "remove", "create/remove", "derive/remove"}
    expected = {(mode, False) for mode in hidden} | {(mode, True) for mode in mixed}
    require(set(pair) == {"control", "candidate"}, "unpaired binaries")
    for variant, records in pair.items():
        require(
            len(records) == len(expected)
            and {(r["mode"], r["visible"]) for r in records} == expected,
            "missing peer control",
        )
        for row in records:
            overlap = row["visible"]
            n = 10 if overlap else 4
            denied = variant == "control" and row["mode"] in mixed
            reason = (
                "mind_receipt_missing"
                if denied
                else ("retired" if overlap else "append_mind")
            )
            require(
                row["stable"] == n
                and row["matched"] == (1 if denied or overlap else n)
                and row["reason"] == reason
                and row["following"] == "reuse",
                "peer prefix mismatch",
            )


def compare_reviews(runs):
    by_arm = {}
    for mode in "ABCD":
        pair = [r for r in runs if r["arm"] == mode]
        total = bill([run["total"] for run in pair], MODEL)
        by_arm[mode] = total["cost"]
        metrics = [r["metrics"] for r in pair]
        print(
            "pooled",
            mode,
            sum(m["correct"] for m in metrics),
            total["input"],
            total["uncached"],
            total["output"],
            f"{total['hit']:.2%}",
            f"{total['cost']:.2f}",
            f"{total['cost'] / by_arm['A'] - 1:+.2%}",
            round(sum(m["after_first_plus_review"] for m in metrics), 2),
            round(sum(m["cold_first_and_review"] for m in metrics), 2),
        )


def verify(data):
    check_peer_edits(data["peer_edits"])
    prior_prefix(data["prior_prefix"])
    audit(data)
    extra = data["replication"]
    audit(extra)
    for trial in (data, extra):
        require(
            Counter(r["arm"] for r in trial["runs"]) == Counter("ABCD"),
            "unpaired review",
        )
    trials = [data, extra]
    all_runs = [run for trial in trials for run in trial["runs"]]
    for r in all_runs:
        turns = Counter()
        fg = [line for line in r["rows"] if line[0] != "review"]
        for line, targets in zip(fg, r["retired_targets"], strict=True):
            row = dict(zip(ROWS, line, strict=True))
            turns.update(targets)
            if row["tx"] is not None:
                require(
                    sum(turns.values()) == row["tx"].get("retire", 0),
                    "incorrect target count",
                )
                turns.clear()
        require(not turns, "unfinished turn")
    require(
        len({(r["binary"], r["schema"], r["fixture"]) for r in all_runs}) == 1,
        "review drift",
    )
    compare_reviews(all_runs)
    require(len(data["retirements"]) == 3, "missing history window")
    for log, rec in zip(data["history"], data["retirements"], strict=True):
        check_pages(log, rec)
    daily = data["retirements"]
    require(
        all(r["model"] == MODEL and r["rates"] == list(RATES[MODEL]) for r in daily),
        "daily rates changed",
    )
    require(
        all(a["to_utc"] == b["from_utc"] for a, b in pairwise(daily)),
        "non-contiguous windows",
    )
    tagged = [r["missing_receipt_usage"] for r in daily if r["missing_receipt_usage"]]
    upper = sum(x["uncached"] for x in tagged) * (RATES[MODEL][0] - RATES[MODEL][1])
    print(
        "receipt reason",
        sum(x["requests"] for x in tagged),
        "direct ceiling",
        round(upper, 2),
        f"{upper / sum(x['all']['cost'] for x in daily):.2%}",
    )
    for sample, modes in ARMS.items():
        probes = data["probes"][sample]
        order = [m for k in (0, 2, 1, 3) for m in modes[k:] + modes[:k]]
        require(
            [p["arm"] for p in probes] == order
            and all(p["stream_complete"] and p["model"] == MODEL for p in probes),
            "incomplete probe",
        )
        require(len({p["hash"] for p in probes}) == len(modes), "duplicate treatment")
        for m in modes:
            group = [p for p in probes if p["arm"] == m]
            require(len({p["hash"] for p in group}) == 1, "probe changed")
            print(
                sample,
                m,
                dict(Counter(op for x in group for op in x["ops"])),
                bill(group, MODEL)["cost"],
            )
    schemas = {MODEL: all_runs[0]["schema"]}
    print("scope correct requests input uncached output hit cost")
    for name, validate in (("readers", readers), ("contracts", contracts)):
        require({r["model"] for r in data[name]} == set(MODELS), "models changed")
        for run in data[name]:
            check_run(run, all_runs[0]["binary"], schemas)
        for model in MODELS:
            validate([r for r in data[name] if r["model"] == model], model)
    check_traces(data)
    costs(data, all_runs)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    verify(json.loads(parser.parse_args().report.read_text()))
