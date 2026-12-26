"""Recompute the archived-dialogue comparison. No network, model, or local DB."""

import json
from collections import defaultdict
from pathlib import Path

from work_cost import RATES, WINDOW, require

DEFAULT = Path(__file__).resolve().parents[2] / "docs/architecture/long_term_maintenance_stage9.json"


def metrics(runs, skip_first=False):
    turns = [t for r in runs for t in r["turns"]]
    rows = []
    for run in runs:
        requests = [r for t in run["turns"] for r in t["requests"]]
        rows.extend(requests[1:] if skip_first else requests)
    price, read, output, write = [round(100 * x) for x in runs[0]["rates"]]
    tokens, cached, generated, writes, urgent = [sum(z[i] for z in rows) for i in range(5)]
    cents = (tokens - cached) * price + cached * read + generated * output + writes * write
    return {
        "correct": sum(t["correct"] is True for t in turns),
        "attempted": len(turns),
        "calls": len(rows),
        "recalls": sum(t["recalls"] for t in turns) if all(t["recalls"] is not None for t in turns) else None,
        "urgent": urgent,
        "input": tokens,
        "cached": cached,
        "hit": round(cached * 100 / tokens, 3) if tokens else None,
        "output": generated,
        "cost": cents / 100,
    }


def check(data):
    groups = defaultdict(list)
    for run in data["runs"]:
        model, scenario, variant = (run[k] for k in ("model", "scenario", "variant"))
        require(run["window"] == WINDOW and run["effort"] == "high", "wrong settings")
        require(tuple(run["rates"]) == RATES[model], "rate table changed")
        rows = [row for turn in run["turns"] for row in turn["requests"]]
        require(rows and all(i >= c >= 0 and i > 0 and o >= 0 and w >= 0
                             and type(e) is bool and h for i, c, o, w, e, h in rows), "usage gap")
        if scenario == "archived":
            require(len(run["views"]) == len(rows) and
                    run["views"][0]["evidence"] == [False, True, True, False], "wrong fixture")
            require(all(v["urgent"] == row[4] for v, row in zip(run["views"], rows)), "pressure mismatch")
            if run["complete"]:
                calls = run["calls"]
                require(sum(calls.get(k, 0) for k in ("event", "frame", "search"))
                        == run["turns"][0]["recalls"], "recall count mismatch")
        elif run["complete"]:
            require(scenario == "audit" and len(run["turns"]) == 14, "missing audit turn")
        if "failure" in run:
            require(not run["complete"] and run["failure"]["usage"] is None
                    and run["failure"]["http"] == 402, "unverified failure must stay separate")
        elif not run["complete"]:
            require(run["turns"][-1]["correct"] is None, "cutoff scored as completed")
        groups[model, scenario, variant].append(run)
    for (model, scenario, variant), runs in groups.items():
        control = groups[model, scenario, "before"][0]
        for run in runs:
            require(run["fixture"] == control["fixture"] and run["system_hash"] == control["system_hash"],
                    "task or prompt changed")
            if variant == "stable":
                require(run["tools_hash"] == control["tools_hash"], "tool schema drift")
    for probe in data["offline_probes"]:
        if "tools_hash" in probe:
            require(groups[probe["model"], "archived", "before"][0]["tools_hash"] == probe["tools_hash"],
                    "offline tool mismatch")
    return groups


if __name__ == "__main__":
    for key, runs in check(json.loads(DEFAULT.read_text())).items():
        scope = "partial, confirmed usage only" if any("failure" in r for r in runs) else "measured"
        print(*key, scope, metrics(runs), "after first request", metrics(runs, True))
