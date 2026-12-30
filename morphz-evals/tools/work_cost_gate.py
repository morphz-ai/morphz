"""Compare matching workloads. Never average request hit percentages or treat
an incomplete task as cheap. Same-revision pairs and prior-release replays use
the same arithmetic, but have different compatibility checks.
"""

import argparse
import itertools
import json
import sys
from pathlib import Path

from work_cost import (
    DETAILS,
    PLATFORM,
    PROBE,
    RATES,
    SIGNATURES,
    TALK,
    TASKS,
    WINDOW,
    aggregate,
    digest,
    has_receipts,
    require,
    table_matches,
)
from work_cost_continuity import analyze, checkpoints, study_rows


def legacy_projection(row):
    budget = row.get("admission") or {}
    return (
        row.get("reason") == "critical_projection"
        and row.get("retry") is True
        and budget.get("full") == budget.get("encoded")
    )


def check_report(report):
    require(report.get("complete") is True, "incomplete trial")
    require(
        report["model"] in RATES
        and report["effort"] == "high"
        and report["window"] == WINDOW,
        "configuration drift",
    )
    require(
        report["view"] in ("full", "discovery")
        and report["mode"] in ("work", "auto", "hinted"),
        "unknown trial",
    )
    require(
        report.get("route") and report.get("binary"),
        "missing route or executable fingerprint",
    )
    turns = report["turns"]
    tasks = next(
        (
            suite
            for suite in (TASKS, PROBE, TALK, SIGNATURES, PLATFORM, DETAILS)
            if report["fixture"] == digest(suite)
        ),
        None,
    )
    long_audit = tasks is None
    if long_audit:
        from work_cost_long import long_tasks

        tasks = long_tasks()
    require(report["fixture"] == digest(tasks), "task or oracle changed")
    require(
        tasks is TASKS or tasks is TALK or report["mode"] == "work",
        "separate audits require Work",
    )
    require(report["rates"] == list(RATES[report["model"]]), "unrecognized rate card")
    require(
        [t["label"] for t in turns] == [x[0] for x in tasks],
        "unexpected or missing turn",
    )
    require(
        all(t["passed"] and t["replies"] == 1 and t["attempts"] for t in turns),
        "capability or delivery failure",
    )
    rows = [row for turn in turns for row in turn["attempts"]]
    require(
        len(rows) == len({r["id"] for r in rows}), "attempt attributed more than once"
    )
    require(
        all(r.get("stream_complete") and r["model"] == report["model"] for r in rows),
        "incomplete wire",
    )
    require(all(r["posture"] in ("chat", "work") for r in rows), "unknown posture")
    require(
        all(r["posture"] == "work" for r in rows)
        if report["mode"] == "work"
        else turns[0]["attempts"][0]["posture"] == "chat",
        "starting posture changed",
    )
    if report["mode"] == "hinted":
        require(
            all(
                t["attempts"][0]["posture"] == ("work" if want else "chat")
                for t, (_, _, _, want) in zip(turns, tasks)
            ),
            "caller preference ignored",
        )
    if report["mode"] == "auto" and tasks is TASKS:
        require(
            turns[1]["attempts"][0]["posture"] == "chat"
            and any(r["posture"] == "work" for r in turns[1]["attempts"]),
            "missed automatic upgrade",
        )
    work = [r for r in rows if r["posture"] == "work"]
    chat_only = tasks is TALK and report["mode"] != "work"
    if chat_only:
        require(not work, "unprompted upgrade during chat")
    if tasks is TALK:
        require(
            all(not t["observed"] and len(t["attempts"]) == 1 for t in turns),
            "unexpected tool call or extra request during chat",
        )
    if tasks is SIGNATURES:
        require(
            all(
                op["op"] in ("lookup.schema", "script")
                for t in turns
                for op in t["observed"]
            ),
            "unexpected operation in signature audit",
        )
    if tasks is DETAILS or tasks is PLATFORM:
        queries = turns if tasks is DETAILS else turns[3:]
        require(
            all(
                op["op"] in ("lookup.schema", "lookup.list", "lookup.describe", "native-search-sources")
                for t in queries for op in t["observed"]
            ) and all(
                op["name"] in ("tool_schema", "host_morphz")
                for t in queries for op in t.get("tool_statuses", [])
            ),
            "unexpected action during parameter inspection",
        )
    if tasks is PLATFORM:
        require(
            all(table_matches(turn, i) for i, turn in enumerate(turns)),
            "incorrect persisted table rows or revision",
        )
    require(
        all(status == "success" for t in turns for status in t.get("lookups", [])),
        "failed platform signature lookup",
    )
    segment = rows if chat_only else work
    require(
        len({r["schema"] for r in segment}) == 1
        and all(r["host"] == report["view"] for r in work),
        "unexpected tool drift",
    )
    # Emergency views never persist a Delta. New preflight projections
    # must retain the ordinary routing key. Archived releases used one
    # emergency-only key and recorded every projection as a retry.
    require(len({r["native"] for r in segment}) == 1, "native schema drift")
    routed = {}
    for r in segment:
        if r.get("reason") == "critical_projection":
            require(
                type(r.get("retry")) is bool and r["delta"] is False and not r.get("seed"),
                "invalid critical projection",
            )
        legacy = legacy_projection(r)
        if not legacy:
            require(
                r.get("cache_key") and r["cache_key"] != digest(None),
                "missing cache key",
            )
        require(
            routed.setdefault(legacy, r["cache_key"]) == r["cache_key"],
            "cache key drift",
        )
    for prior, current in itertools.pairwise(rows):
        if (
            prior["posture"] == current["posture"] == "work"
            and current.get("reason") in ("reuse", "append_mind")
            and prior.get("reason") != "critical_projection"
        ):
            require(
                current.get("matched", 0) >= 2, "reused Delta lost its seed on the wire"
            )
    for t in turns:
        modes = [r["posture"] for r in t["attempts"]]
        require(modes == sorted(modes), "posture downgraded within a turn")
        require(all(op["ok"] for op in t["observed"]), "failed domain action")
    require(
        all(r["host"] == "none" for r in rows if r["posture"] == "chat"),
        "chat exposes Work tools",
    )
    require(
        any(r.get("delta") and r.get("matched", 0) >= 2 for r in segment),
        "no stable prefix reuse",
    )
    if long_audit:
        require(
            all(t["writes"] == t["total"] == 0 for t in turns),
            "unexpected long-task mutation",
        )
        require(
            sum(t["maintenance"] for t in turns) > 0
            and max(r["input"] for r in rows) >= 0.75 * report["window"],
            "long task did not exercise pressure and maintenance",
        )
    else:
        for i, (t, (_, _, _, wanted)) in enumerate(zip(turns, tasks)):
            require(
                t["writes"] == t["total"] == int(tasks is TASKS and i >= 2),
                "missing, wrong or duplicate side effect",
            )
            require(
                has_receipts(t["observed"], wanted),
                "missing business receipt",
            )
    metrics = aggregate(rows, report["rates"])
    for window, data in metrics.items():
        require(
            data and data["hit"] is not None and report[window] == data,
            "aggregate differs from physical attempts",
        )
    for key, period in (("all", rows), ("after_first", rows[1:])):
        metrics[key]["critical"] = sum(
            r.get("reason") == "critical_projection" for r in period
        )
    if any("cache_wire" in r for r in rows):
        for r in segment:
            if not legacy_projection(r):
                require(
                    checkpoints(r.get("cache_wire"))
                    and r["cache_wire"]["items"] == r.get("items"),
                    "missing or invalid wire receipt",
                )
        continuity = analyze(list(study_rows(report)))
        # Pair details are reproducible from receipts; keep CI output bounded.
        metrics["continuity"] = {k: v for k, v in continuity.items() if k != "pairs"}
    return metrics, segment[0]["native"]


def cost_difference(a, b, rates):
    # Disjoint billed quantities. Reasoning tokens are part of output.
    return {
        key: round((b[key] - a[key]) * rate, 6)
        for key, rate in zip(
            ("uncached", "cached", "output", "write"), rates, strict=True
        )
    }


def turn_differences(before, after):
    rates = before["rates"]
    result = []
    for old, new in zip(before["turns"], after["turns"], strict=True):
        turns = (old, new)
        a, b = (aggregate(t["attempts"], rates)["all"] for t in turns)
        result.append(
            {
                "turn": old["label"],
                "cost_delta": round(b["cost"] - a["cost"], 6),
                "components": cost_difference(a, b, rates),
                "requests": [a["requests"], b["requests"]],
                "maintenance": [t.get("maintenance") for t in turns],
                "reasons": [[r.get("reason") for r in t["attempts"]] for t in turns],
            }
        )
    return sorted(result, key=lambda d: abs(d["cost_delta"]), reverse=True)


def matched_platform_views(before, after):
    def work(report):
        return [r for t in report["turns"] for r in t["attempts"] if r["posture"] == "work"]

    full, lean = work(before), work(after)
    contracts = {r.get("native_contract") for r in full + lean}
    return (
        bool(full and lean)
        and len(contracts) == 1 and None not in contracts
        and all(r.get("platform_lookup") is False for r in full)
        and all(r.get("platform_lookup") is True for r in lean)
    )


def compare(before, after, growth=0.05, hit_drop=0.02):
    require(0 <= growth < 1 and 0 <= hit_drop <= 1, "invalid regression thresholds")
    for key in ("effort", "model", "fixture", "window", "mode", "rates", "route"):
        require(before.get(key) == after.get(key), f"mismatched {key}")
    require(
        before.get("registered", False) == after.get("registered", False),
        "mixed manifest selection",
    )
    old, native = check_report(before)
    new, other = check_report(after)
    if before["view"] != after["view"]:
        require(
            not before.get("registered", False)
            and before["view"] == "full"
            and after["view"] == "discovery"
            and before["binary"] == after["binary"]
            and (native == other or matched_platform_views(before, after)),
            "not a controlled full vs discovery pair",
        )
    failures = []
    changes = {}
    for period in ("all", "after_first"):
        a, b = old[period], new[period]
        changes[period] = {"cost_delta": cost_difference(a, b, before["rates"])}
        for k in (
            "input",
            "cost",
            "cached",
            "uncached",
            "write",
            "output",
            "requests",
            "retries",
            "zero",
            "hit",
            "seed_count",
            "critical",
        ):
            changes[period][k] = [a[k], b[k]]
        if b["critical"] and not a["critical"]:
            failures.append(f"{period} newly requires critical projection")
        for k in ("cost", "input"):
            if b[k] > a[k] * (1 + growth):
                failures.append(f"{period} {k} grew beyond {growth:.1%}")
        if a["hit"] - b["hit"] > hit_drop:
            failures.append(f"{period} cache hit loss beyond {hit_drop * 100:.1f} pp")
    changes["turns"] = turn_differences(before, after)
    return {"changes": changes, "failures": failures}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--growth", type=float, default=0.05)
    parser.add_argument("--hit-drop", type=float, default=0.02)
    args = parser.parse_args()
    try:
        result = compare(
            json.loads(args.before.read_text()),
            json.loads(args.after.read_text()),
            args.growth,
            args.hit_drop,
        )
    except (OSError, KeyError, TypeError, ValueError) as e:
        sys.exit(f"Invalid regression comparison: {e}")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if result["failures"]:
        sys.exit(1)
