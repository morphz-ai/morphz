"""Offline checks and bills for deployed A with/without a single reminder."""

import argparse
import json
from collections import Counter
from pathlib import Path

from work_cost import RATES, WINDOW, aggregate, require
from work_cost_autonomy_report import turn_labels
from work_cost_branches import MODEL
from work_cost_cue import AUDIT, CHAINS, CUE, FRESH, OTHER, PLACEMENTS, STUDY
from work_cost_feedback_report import ORIGINAL
from work_cost_frequency_report import behavior

LEDGER = ORIGINAL.with_name("long_term_maintenance_stage7.json")
PLAN = [
    (s, i, arm)
    for s, arms in {"audit": AUDIT, **OTHER}.items()
    for i, arm in enumerate(arms, 1)
]


def rows(study):
    return [r for t in study["turns"] for r in t["rows"]]


def compare(before, after, cue):
    require(
        before["stride"] == after["stride"] == 1
        and before["key"] == after["key"]
        and before["key"]
        and before["properties"] == after["properties"]
        and len(before["prefixes"]) == before["items"] >= 2
        and len(after["prefixes"]) == after["items"] == before["items"] + int(cue)
        and before["prefixes"] == after["prefixes"][: before["items"]]
        and (before["request"] != after["request"]) == cue,
        "altered request or wrong reminder",
    )


def part_check(padded, sent):
    require(
        padded["items"] == sent["items"] >= 3
        and padded["stride"] == sent["stride"] == 1
        and padded["prefixes"][:2] == sent["prefixes"][:2]
        and padded["prefixes"][2] != sent["prefixes"][2]
        and padded["request"] != sent["request"]
        and padded["key"] == sent["key"]
        and padded["properties"] == sent["properties"],
        "wrong text-part placement",
    )


def validate_trials(trials, fresh=None, pressure=None):
    plan = PLAN
    if fresh is not None:
        require(
            len(trials) == len(PLAN) and len(fresh) == len(FRESH),
            "incomplete fresh pair",
        )
        plan = PLAN + [("audit", 0, arm) for arm in FRESH]
        trials = trials + fresh
    if pressure is not None:
        require(len(pressure) == len(OTHER), "missing placement workload")
        plan = plan + [(s, 3, "part") for s in OTHER]
        trials = trials + pressure
    fresh_heads = set()
    old = {
        d["scenario"]: d
        for d in json.loads(ORIGINAL.read_text())
        if d["model"] == MODEL and d["arm"] == "A"
    }
    require(
        len(trials) == len(plan)
        and len({(d["binary"], d["version"]) for d in trials}) == 1,
        "unpaired or mixed builds",
    )
    paid = set()
    for d, (scenario, index, arm) in zip(trials, plan, strict=True):
        isolated = index == 0
        seen = {}
        if isolated:
            head = rows(d)[0]["wire_out"]["prefixes"][1]
            require(head not in fresh_heads, "overlapping fresh prefixes")
            fresh_heads.add(head)
        require(
            d["scenario"] == scenario
            and d["arm"] == arm
            and d["study"] == STUDY
            and d["model"] == MODEL
            and tuple(d["rates"]) == RATES[MODEL]
            and d["window"] == WINDOW
            and d["effort"] == "high"
            and d["fixture"] == old[scenario]["fixture"]
            and d["live"]
            and d["complete"]
            and not d.get("failed"),
            "wrong control or incomplete study",
        )
        require(
            [t["task"] for t in d["turns"]] == turn_labels(scenario)
            and all(
                t["rows"]
                and type(t["correct"]) is bool
                and (not t["correct"] or t["delivered"] == 1)
                for t in d["turns"]
            ),
            "missing turn or invalid delivery",
        )
        for t in d["turns"]:
            if t["task"].startswith("wave"):
                require(
                    t["pages"]["delivered"] == 4 and t["rows"][0]["originals"] == 4,
                    "missing evidence",
                )
                if scenario == "join" and t["correct"]:
                    require(t["pages"].get("reads", 0) > 0, "missing read")
        ref = rows(old[scenario])[0]
        for n, r in enumerate(rows(d), 1):
            require(
                r["order"] == n and r["sent"] not in paid,
                "missing or duplicate request",
            )
            paid.add(r["sent"])
            require(
                r["protected"]
                and r["sent_system"] == ref["sent_system"]
                and r["sent_schema"] == ref["sent_schema"]
                and r["feedback"] == (CUE if arm != "A" else None)
                and r["changed"] == (arm != "A" or isolated)
                and r["receipt"] == r["wire_in"]["request"]
                and r["sent"] == r["wire_out"]["request"],
                "wrong A policy or mismatched receipt",
            )
            require(
                sum(r["removed"].values()) == r["ops"].get("retire", 0),
                "invalid retirement",
            )
            before, sent = r["wire_in"], r["wire_out"]
            base = r["padded"] if isolated else before
            if not isolated and arm == "part":
                require(r["padded"] == before, "modified pressure control")
            require(
                r["before_feedback"] == base["request"], "wrong control fingerprint"
            )
            if isolated:
                require(
                    before["key"] == base["key"]
                    and before["properties"] == base["properties"]
                    and before["items"] == base["items"]
                    and before["prefixes"][0] == base["prefixes"][0]
                    and before["prefixes"][1] != base["prefixes"][1] == head,
                    "invalid fresh head",
                )
            if isolated or arm == "part":
                src, dst = before["prefixes"][2], sent["prefixes"][2]
                require(seen.setdefault(src, dst) == dst, "seed mutated on reuse")
            if arm == "part":
                part_check(base, sent)
            else:
                compare(base, sent, arm == "cue")
        behavior([d])


def probe_plan(probes):
    return CHAINS if len(probes) == len(CHAINS) * 5 else CHAINS + PLACEMENTS


def validate_probes(study, probes, proxy=None):
    plan = probe_plan(probes)
    selected = [
        r
        for r in rows(study)
        if r["seed"] and r["reason"] == "retired" and r["wire_out"]["items"] == 3
    ][:5]
    require(
        len(selected) == 5 and len(probes) == 5 * len(plan), "incomplete diagnostic"
    )
    sources, heads, thirds = {}, set(), {}
    for i, (policy, pattern, pad) in enumerate(plan):
        chain = probes[i * 5 : i * 5 + 5]
        first = chain[0]["padded"]
        head = first["prefixes"][1]
        require(
            head not in heads and head != selected[0]["wire_out"]["prefixes"][1],
            "overlapping probe heads",
        )
        heads.add(head)
        for j, (p, r) in enumerate(zip(chain, selected, strict=True)):
            a, b = p["padded"], p["wire"]
            require(
                (p["policy"], p["pattern"], p["pad"], p["step"])
                == (policy, pattern, pad, j + 1)
                and p["source"] == r["sent"]
                and (p["source"] == p["policy_request"]) == (policy == "A")
                and sources.setdefault((policy, j), p["policy_request"])
                == p["policy_request"]
                and thirds.setdefault(j, p["third"]) == p["third"],
                "unmatched frozen history",
            )
            require(
                a["items"] == 3
                and a["prefixes"][:2] == first["prefixes"][:2]
                and a["key"] == r["wire_out"]["key"]
                and a["properties"] == first["properties"]
                and (a["properties"] == r["wire_out"]["properties"]) == (policy == "A"),
                "unstable probe prefix",
            )
            if pattern[j] == "p":
                part_check(a, b)
            else:
                compare(a, b, pattern[j] == "1")
    require(len(set(thirds.values())) == 5, "duplicate tail")
    if proxy is not None:
        for p, x in zip(probes, proxy, strict=True):
            n = 0 if p["step"] == 1 else 2
            require(
                x["before"] == p["wire"]["request"]
                and x["index"] == p["step"]
                and x["items"]
                == x["forwarded_items"]
                == p["wire"]["items"]
                == x["after"]["items"]
                and x["changed_positions"] == [0]
                and x["system_to_developer"]
                and x["same_input_except_role"]
                and x["cue_preserved"]
                and x["stable_properties"]
                and x["same_key"]
                and x["after"]["key"] == p["wire"]["key"]
                and x["common"] == x["forwarded_common"] == n
                and not x["added_image_generation"],
                "proxy mutation",
            )
    bill = aggregate([dict(p, id=p["wire"]["request"]) for p in probes], RATES[MODEL])[
        "all"
    ]
    require(bill["requests"] == len(probes), "duplicate probe")
    return bill


def report(data):
    ds = data["trials"]
    fresh = data.get("fresh")
    pressure = data.get("pressure")
    validate_trials(ds, fresh, pressure)
    candidate = [d for d in ds[4:] if d["arm"] == "A"] + (pressure or [])
    print(
        "GROUP ARM CORRECT CALLS TX RETIRED REBUILDS MENTIONS RECALL INPUT HIT MISS OUTPUT RATE COST RATE_WO_FIRST COST_WO_FIRST"
    )
    # The two audit pairs are repeated measurements of one task, not two
    # different workloads. Each total includes exactly one of those pairs.
    for group, sample in [
        ("audit1", ds[:2]),
        ("audit2", ds[2:4]),
        ("audits", ds[:4]),
        *((s, [d for d in ds if d["scenario"] == s]) for s in OTHER),
        ("four", ds[:2] + ds[4:]),
        ("four_repeat", ds[2:]),
        *([("fresh", fresh)] if fresh else []),
        *(
            [
                ("candidate_" + s, [d for d in candidate if d["scenario"] == s])
                for s in OTHER
            ]
            if pressure
            else []
        ),
        *([("candidate_four", fresh + candidate)] if pressure and fresh else []),
    ]:
        for arm in ("A", "part" if any(d["arm"] == "part" for d in sample) else "cue"):
            selected = [d for d in sample if d["arm"] == arm]
            c, b, t = behavior(selected)
            print(
                group,
                arm,
                f"{c['correct']}/{c['turns']}",
                b["requests"],
                c["commits"],
                c["rebase_retired"],
                c["seed_after_initial"],
                c["mentions"],
                c["recall"],
                b["input"],
                b["cached"],
                b["uncached"],
                b["output"],
                f"{b['hit']:.2%}",
                f"{b['cost']:.2f}",
                f"{t['hit']:.2%}",
                f"{t['cost']:.2f}",
            )
    print(
        "ALL ACTUAL TASKS (audit repeats and candidate runs included once)",
        aggregate(
            [
                dict(r, id=r["sent"])
                for d in ds + (fresh or []) + (pressure or [])
                for r in rows(d)
            ],
            RATES[MODEL],
        )["all"],
    )
    print("AUDIT ARM INITIAL_HIT RETIRED_HITS")
    for d in ds[:4] + (fresh or []):
        print(
            d["arm"],
            rows(d)[0]["cached"],
            dict(
                Counter(
                    r["cached"]
                    for r in rows(d)
                    if r["seed"] and r["reason"] == "retired"
                )
            ),
        )
    if "probes" in data:
        probes = data["probes"]
        bill = validate_probes(ds[0], probes, data.get("proxy"))
        print("DIAGNOSTIC ONLY", bill)
        for i, (policy, pattern, _) in enumerate(probe_plan(probes)):
            print(policy, pattern, *[p["cached"] for p in probes[i * 5 : i * 5 + 5]])


def load_runs(directory):
    result = {
        "trials": [
            json.loads((directory / f"{s}-{i}-{arm}.json").read_text())
            for s, i, arm in PLAN
        ]
    }
    for key, name in (("probes", "probe"), ("proxy", "relay")):
        path = directory / f"{name}.json"
        if path.exists():
            result[key] = json.loads(path.read_text())
    if (directory / "placement.json").exists():
        result["probes"].extend(json.loads((directory / "placement.json").read_text()))
        if "proxy" in result:
            result["proxy"].extend(
                json.loads((directory / "placed-relay.json").read_text())
            )
    if any((directory / f"fresh-{key}.json").exists() for key in FRESH):
        result["fresh"] = [
            json.loads((directory / f"fresh-{key}.json").read_text()) for key in FRESH
        ]
    if any((directory / f"part-{scenario}.json").exists() for scenario in OTHER):
        result["pressure"] = [
            json.loads((directory / f"part-{scenario}.json").read_text())
            for scenario in OTHER
        ]
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger", nargs="?", type=Path, default=LEDGER)
    target = parser.parse_args().ledger
    report(load_runs(target) if target.is_dir() else json.loads(target.read_text()))
