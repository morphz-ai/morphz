"""Build and recheck a shareable record, without payloads, host paths or identities."""

import argparse
import json
from collections import Counter
from pathlib import Path
from statistics import median

from work_cost import RATES, WINDOW, aggregate, digest, require
from work_cost_branches import MODEL
from work_cost_consolidation import setup, tasks

FIELDS = ("input", "cached", "output", "write", "seed", "reason", "retry", "reports")
ROWS = ("turn", *FIELDS, "assignment", "critical", "seconds", "tx", "correct")


def publish(path):
    r = json.loads(path.read_text())
    n, size, arm = r["count"], r["batches"], r["arm"]
    expected = tasks(n)
    require(
        r["complete"]
        and r["live"]
        and r["model"] == MODEL
        and r["effort"] == "high"
        and r["window"] == WINDOW
        and r["rates"] == list(RATES[MODEL]),
        "unmatched run",
    )
    require(
        digest([expected, [setup(i, "", size) for i in range(size + 4)]])
        == r["fixture"],
        "dataset changed",
    )
    worker = r.get("background", [])
    require(len(worker) == int(arm in "CD"), "missing reviewer")
    if worker:
        require(
            not r["review"].get("invalid") and not r["review"].get("refused_extra"),
            "invalid or extra reviewer attempt",
        )
    inputs = [row for t in r["turns"] for row in t["rows"]]
    require(
        all(
            row["protected"]
            and row["cache_wire"]
            and row["schema"] == inputs[0]["schema"]
            for row in inputs
        ),
        "changed tools, missing protected frame or incomplete usage proof",
    )
    require(
        all(
            row["frames"] == row["reports"] == 8
            and not row["protected"]
            and row["schema"] == inputs[0]["schema"]
            for row in worker
        ),
        "worker scope",
    )
    require(
        all(
            row["stream_complete"]
            and row["model"] == MODEL
            and row["posture"] == "work"
            for row in inputs + worker
        ),
        "incomplete SSE or posture change",
    )
    require(
        aggregate(inputs + worker, r["rates"])["all"] == r["all"], "cost inconsistency"
    )
    require(
        len({item["id"] for item in inputs + worker}) == len(inputs + worker),
        "duplicate",
    )
    public = []
    for (label, *_), turn in zip(expected, r["turns"], strict=True):
        require(label == turn["turn"] and turn["rows"], "workload mismatch")
        ops = sum((Counter(x) for x in turn["tx"]), Counter())
        for i, row in enumerate(turn["rows"]):
            last = i == len(turn["rows"]) - 1
            public.append(
                [
                    label,
                    *[row.get(k) for k in FIELDS],
                    row["admission"]["assignment"],
                    row["critical"],
                    turn["seconds"] if last else None,
                    dict(ops) if last else None,
                    turn["correct"] if last else None,
                ]
            )
    for row in worker:
        public.append(
            [
                "review",
                *[row.get(k) for k in FIELDS],
                None,
                row["critical"],
                None,
                None,
                None,
            ]
        )
    out = {
        k: r[k]
        for k in (
            "binary",
            "version",
            "fixture",
            "model",
            "effort",
            "window",
            "batches",
            "count",
            "arm",
            "rates",
        )
    }
    out.update(schema=inputs[0]["schema"], rows=public, total=r["all"])
    if worker:
        out["review"] = {
            k: v
            for k, v in r["review"].items()
            if k
            in {
                "opportunity",
                "base",
                "overlap",
                "intent",
                "prepared_s",
                "boundary",
                "seconds",
                "commits",
                "status",
                "after",
                "rebased",
                "relief",
                "veto",
            }
        }
    return out


def interrupted(path):
    t = json.loads(path.read_text())
    require(t["live"] and not t["complete"] and t["unsettled"], "not interrupted")
    # Only the settled, in-order foreground prefix is comparable. Do not
    # infer the status or cost of the last (possibly HTTP 200) stream.
    fields = ("http", "input", "cached", "output", "write")
    expected = tasks(t["count"])
    require(
        t["arm"] in ("A", "B") and len(t["turns"]) < len(expected),
        "only an interrupted foreground control is supported",
    )
    settled = []
    turns = []
    for i, turn in enumerate(t["turns"]):
        require(turn["turn"] == expected[i][0], "not a common prefix")
        settled.extend(turn["rows"])
        turns.append([len(turn["rows"]), turn["correct"]])
    require(
        all(
            row["stream_complete"]
            and row["cache_wire"]
            and row["model"] == MODEL
            and [raw.get(k) for k in fields] == [row.get(k) for k in fields]
            for row, raw in zip(settled, t["unsettled"][: len(settled)], strict=True)
        ),
        "unverified interrupted prefix",
    )
    # Wire rows overlap completed turns. Keep one source, including failed sends.
    return {
        "fixture": t["fixture"],
        "arm": t["arm"],
        "turns": turns,
        "settled_reasons": [r["reason"] for r in settled],
        "wire": [
            [r.get(k) for k in fields] if r.get("stream_complete") else [r.get("http")]
            for r in t["unsettled"]
        ],
    }


def prefix(run, n):
    # Charge an already started reviewer once, including a later veto.
    used = []
    ended = 0
    for i, line in enumerate(run["rows"]):
        row = dict(zip(ROWS, line, strict=True), id=i + 1)
        if row["turn"] == "review" or ended < n:
            used.append(row)
            ended += int(row["correct"] is not None)
    require(n and n == ended, "invalid comparison length")
    return aggregate(used, run["rates"])["all"]["cost"]


def check_history(log):
    c = log["counts"]
    n = sum(x["closed"] for x in log["closed"].values())
    require(
        0 <= c.get("cached", 0) <= c.get("total_input", 0)
        and c.get("post_commit", 0) == n + c["censored_before_next_assignment"]
        and c.get("capacity_commits", 0)
        == c.get("post_commit", 0)
        + c["no_comparable_followup"]
        + c.get("intervening_version_or_overlap", 0)
        and n == sum(x.get("closed", 0) for x in log["by_kind"].values()),
        "inconsistent observations",
    )
    for name in ("repeated_pressure_proxy", "also_require_previous_stall"):
        rule = log[name]
        require(
            sum(rule.values()) == n
            and rule.get("flag_empty", 0) + rule.get("other_empty", 0)
            == sum(x["no_work"] for x in log["closed"].values()),
            "inconsistent proxy",
        )


def audit(data):
    require(data["columns"] == list(ROWS), "schema changed")
    require(data["runs"], "empty study")
    for log in data.get("history", []):
        check_history(log)
    groups = {}
    for r in data["runs"]:
        rows = [
            dict(zip(ROWS, line, strict=True), id=i + 1)
            for i, line in enumerate(r["rows"])
        ]
        fg = [row for row in rows if row["turn"] != "review"]
        bg = [row for row in rows if row["turn"] == "review"]
        require(len(bg) == int(r["arm"] in ("C", "D")), "missing or extra reviewer")
        require(
            r["model"] == MODEL
            and r["window"] == WINDOW
            and r["effort"] == "high"
            and r["rates"] == list(RATES[MODEL]),
            "study drift",
        )
        require(
            digest(
                [
                    tasks(r["count"]),
                    [setup(i, "", r["batches"]) for i in range(r["batches"] + 4)],
                ]
            )
            == r["fixture"],
            "fixture drift",
        )
        if bg:
            candidate = r["review"]
            require(
                candidate["status"] in ("committed", "aborted", "skipped")
                and candidate["commits"] == int(candidate["status"] == "committed")
                and candidate["overlap"] == (r["arm"] == "D")
                and bg[0]["reports"] == 8,
                "unsettled proposal",
            )
        counts = aggregate(rows, r["rates"])["all"]
        require(counts == r["total"], "posted totals do not balance")
        trial = groups.setdefault(r["fixture"], {})
        require(r["arm"] not in trial, "duplicate arm")
        trial[r["arm"]] = r
        turns = [x for x in fg if x["correct"] is not None]
        require(
            [x["turn"] for x in turns] == [t[0] for t in tasks(r["count"])],
            "incomplete sequence",
        )
        next_turn = iter(turns)
        end = next(next_turn)
        for x in fg:
            require(end and x["turn"] == end["turn"], "unexpected attempt")
            if x is end:
                end = next(next_turn, None)

        def bill(xs, rates=r["rates"]):
            return aggregate(xs, rates)["all"]["cost"] if xs else 0

        hypothetical = counts["cost"] + (
            fg[0]["cached"] + sum(x["cached"] for x in bg)
        ) * (r["rates"][0] - r["rates"][1])
        metrics = {
            "correct": sum(t["correct"] for t in turns),
            "failures": [t["turn"] for t in turns if not t["correct"]],
            "foreground": len(fg),
            "reviewer_cost": bill(bg),
            "after_first_plus_review": bill(fg[1:] + bg),
            "cold_first_and_review": round(hypothetical, 2),
            "p50": round(median(t["seconds"] for t in turns), 3),
            "first_delivery": round(
                turns[0]["seconds"]
                + (r["review"]["seconds"] if r["arm"] == "C" else 0),
                3,
            ),
            "warnings": sum(t["assignment"] == "owner" for t in fg),
            "retire_without_assignment": sum(
                any(k.startswith("retire") for k in t["tx"])
                and not any(
                    a["assignment"] in ("owner", "critical")
                    for a in fg
                    if a["turn"] == t["turn"]
                )
                for t in turns
            ),
            "emergencies": sum(t["critical"] for t in fg),
            "turns_with_tx": sum(bool(t["tx"]) for t in turns),
            "retire_turns": sum(
                any(k.startswith("retire") for k in t["tx"]) for t in turns
            ),
            "reasons": dict(Counter(t["reason"] for t in fg)),
        }
        if "metrics" in r:
            require(r["metrics"] == metrics, "metric drift")
        r["metrics"] = metrics
    for attempt in data.get("interruptions", []):
        r = groups[attempt["fixture"]][attempt["arm"]]
        known = [
            dict(
                zip(("http", "input", "cached", "output", "write"), row, strict=True),
                id=i + 1,
            )
            for i, row in enumerate(attempt["wire"])
            if len(row) > 1
        ]
        unknown = len(attempt["wire"]) - len(known)
        n = len(attempt["turns"])
        paid = sum(t[0] for t in attempt["turns"])
        require(
            unknown
            and n <= r["count"]
            and paid <= len(known)
            and paid == len(attempt["settled_reasons"])
            and all(len(x) == 5 for x in attempt["wire"][:paid]),
            "not interrupted",
        )
        measured = aggregate(known, r["rates"])["all"]
        print(
            "incomplete",
            r["arm"],
            len(known),
            "known cost",
            measured["cost"] if measured else None,
            "unpriced",
            unknown,
        )
        if n:
            print(
                "matched",
                n,
                "turns",
                sum(t[1] for t in attempt["turns"]),
                "correct",
                attempt["settled_reasons"].count("retired"),
                "retirement rebuilds",
                "interrupted arm",
                aggregate(known[:paid], r["rates"])["all"]["cost"],
                "completed arms",
                {
                    k: round(prefix(v, n), 2)
                    for k, v in groups[attempt["fixture"]].items()
                },
            )
    for trial in groups.values():
        require(set(trial) == set("ABCD"), "incomplete matrix")
        require(
            len(
                {
                    (
                        r["binary"],
                        r["schema"],
                        r["model"],
                        r["effort"],
                        r["window"],
                        tuple(r["rates"]),
                    )
                    for r in trial.values()
                }
            )
            == 1,
            "mismatched conditions",
        )
        base = trial["A"]["total"]["cost"]
        for k in "ABCD":
            r = trial[k]
            t, m = r["total"], r["metrics"]
            print(
                r["count"] + 1,
                k,
                m["correct"],
                t["requests"],
                t["input"],
                t["uncached"],
                t["output"],
                round(t["hit"] * 100, 2),
                round(t["cost"], 2),
                round((t["cost"] / base - 1) * 100, 2),
                m["warnings"],
                m["retire_turns"],
                m["p50"],
                m["first_delivery"],
                m["cold_first_and_review"],
                m["failures"],
            )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("record", type=Path)
    p.add_argument("--from-runs", type=Path, nargs="+")
    p.add_argument(
        "--history",
        type=Path,
        nargs="+",
        help="aggregate outputs of work_cost_maintenance.py",
    )
    p.add_argument("--interrupted", type=Path, nargs="+")
    a = p.parse_args()
    if a.from_runs:
        require(not a.record.exists(), "refuse to replace evidence")
        runs = [publish(path) for path in a.from_runs]
        sources = [
            json.loads(path.read_text())
            for path in [*a.from_runs, *(a.interrupted or [])]
        ]
        require(
            len({t["route"] for t in sources}) == 1 and sources[0]["route"],
            "unmatched route",
        )
        require(
            len(
                {
                    (
                        t["binary"],
                        t["model"],
                        t["window"],
                        t["effort"],
                        tuple(t["rates"]),
                    )
                    for t in sources
                }
            )
            == 1,
            "incomparable interruption",
        )
        data = {"columns": list(ROWS), "runs": runs}
        if a.history:
            data["history"] = [json.loads(path.read_text()) for path in a.history]
        if a.interrupted:
            data["interruptions"] = [interrupted(path) for path in a.interrupted]
        audit(data)
        # One physical attempt per line for legible diffs.
        document = json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False)
        for run in runs:
            rendered = json.dumps(run["rows"], ensure_ascii=False, indent=2).replace(
                "\n", "\n      "
            )
            lines = [json.dumps(row, ensure_ascii=False) for row in run["rows"]]
            document = document.replace(
                rendered, "[\n        " + ",\n        ".join(lines) + "\n      ]", 1
            )
        require(json.loads(document) == data, "record serialization failed")
        with a.record.open("x") as file:
            file.write(document + "\n")
    else:
        audit(json.loads(a.record.read_text()))
