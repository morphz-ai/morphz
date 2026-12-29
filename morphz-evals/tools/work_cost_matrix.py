"""Run or recheck the Desktop regression matrix. Each cell owns a fresh
Runtime and Host. Only a user-selected prior run may serve as a baseline.
"""

import argparse
import json
import os
import sys
from pathlib import Path

from work_cost import DEFAULT_MODELS, PROBE, RATES, TASKS, digest, record, require, run
from work_cost_gate import check_report, compare
from work_cost_long import long_tasks


def matrix(
    models, folder, binary=None, baseline=None, include_long=False, include_probe=False
):
    if binary is not None:
        require(
            os.environ.get("MORPHZ_EVAL_BASE_URL")
            and os.environ.get("MORPHZ_EVAL_KEY"),
            "live regression requires scoped credentials",
        )
        require(binary.is_file(), "missing Runtime executable")
        folder.mkdir(mode=0o700, parents=True, exist_ok=False)
    else:
        require(folder.is_dir(), "missing report directory")
    if baseline:
        require(
            baseline.is_dir() and baseline.resolve() != folder.resolve(),
            "choose a different, existing baseline",
        )
    cases = [
        (
            "apps",
            TASKS,
            [
                (view, mode)
                for mode in ("work", "auto", "hinted")
                for view in ("full", "discovery")
            ],
        )
    ]
    if include_probe:
        cases.append(("probe", PROBE, [("full", "work"), ("discovery", "work")]))
    if include_long:
        cases.append(("long", long_tasks(), [("full", "work"), ("discovery", "work")]))
    results = {
        "has_baseline": bool(baseline),
        "cells": {},
        "comparisons": {},
        "failures": [],
    }
    failures = results["failures"]

    def evaluate(key, old, new):
        result = compare(old, new)
        results["comparisons"][key] = result["changes"]
        failures.extend(f"{key} {issue}" for issue in result["failures"])

    for model in models:
        contracts = {}
        for suite, tasks, cells in cases:
            controls = {}
            for view, mode in cells:
                name = f"{model}-{suite}-{view}-{mode}"
                path = folder / (name + ".json")
                try:
                    if binary is not None:
                        run(binary, model, view, mode, path, tasks)
                    # Use the exact durable receipt, including serialized rate
                    # and enum values, in both live and offline checks.
                    report = json.loads(path.read_text())
                    require(
                        (
                            report["fixture"],
                            report["model"],
                            report["mode"],
                            report["view"],
                        )
                        == (digest(tasks), model, mode, view),
                        "report does not belong to this cell",
                    )
                    metrics, _ = check_report(report)
                    # No mixed release, endpoint or Host during a round.
                    work = next(
                        r
                        for turn in report["turns"]
                        for r in turn["attempts"]
                        if r["posture"] == "work"
                    )
                    stamp = (report["binary"], report["route"], work["schema"])
                    require(
                        contracts.setdefault(view, stamp) == stamp,
                        "Runtime, route or tool definitions changed between cells",
                    )
                    results["cells"][name] = metrics
                    if view == "full":
                        controls[mode] = report
                    else:
                        require(mode in controls, "missing full control")
                        evaluate(name + "/full-vs-discovery", controls[mode], report)
                    if baseline:
                        old = json.loads((baseline / path.name).read_text())
                        require(old["view"] == view, "wrong baseline tool view")
                        evaluate(name + "/historical", old, report)
                except (KeyError, TypeError, ValueError, OSError, RuntimeError) as exc:
                    failures.append(f"{name} {type(exc).__name__} {exc}")
                if binary is not None:
                    record(folder / "summary.json", results)
    return results


def comparison_summary(result):
    yield "## Context and tool regression"
    yield ""
    yield (
        "Historical and paired checks"
        if result["has_baseline"]
        else "Paired checks only"
    )
    yield ""
    yield "Costs use per-model input equivalents, including uncached requests and retries."
    yield ""
    yield "| Comparison | Input | Cache hit | Cost | Cost after first | Largest cost change |"
    yield "|---|---:|---:|---:|---:|---|"
    for name, change in result["comparisons"].items():
        a, b = change["all"], change["after_first"]
        top = change["turns"][0]

        def pair(values, fmt):
            return " → ".join(format(n, fmt) for n in values)

        yield (
            f"| {name} | {pair(a['input'], ',')} | {pair(a['hit'], '.2%')} | "
            f"{pair(a['cost'], ',.1f')} | {pair(b['cost'], ',.1f')} | "
            f"{top['turn']} ({top['cost_delta']:+,.1f}) |"
        )
    yield ""
    # Never copy an upstream exception, URL or response body to a job summary.
    if result["failures"]:
        yield f"Failed checks: {len(result['failures'])}. See receipts and the job log."
    else:
        yield f"Passed all {len(result['cells'])} runs."


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument(
        "--bin", type=Path, help="run against a real model using an isolated binary"
    )
    source.add_argument(
        "--recheck", action="store_true", help="no model calls, read existing --out"
    )
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument(
        "--model", choices=RATES, action="append", help="default is both models"
    )
    parser.add_argument("--long", action="store_true")
    parser.add_argument("--probe", action="store_true")
    parser.add_argument(
        "--baseline",
        type=Path,
        help="approved, immutable previous --out for the same route",
    )
    args = parser.parse_args()
    try:
        result = matrix(
            list(dict.fromkeys(args.model or DEFAULT_MODELS)),
            args.out,
            args.bin.resolve() if args.bin else None,
            args.baseline,
            args.long,
            args.probe,
        )
    except (OSError, ValueError) as exc:
        sys.exit(str(exc))
    if path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(path).open("a", encoding="utf-8") as output:
            print(*comparison_summary(result), sep="\n", file=output)
    if not result["has_baseline"]:
        print(
            "No historical comparison. Only the current paired experiment is evaluated."
        )
    for name, periods in result["cells"].items():
        for period, v in periods.items():
            if v is None:
                print(name, period, "unavailable")
                continue
            hit = "n/a" if v["hit"] is None else f"{v['hit']:.2%}"
            print(
                name,
                period,
                f"calls={v['requests']} input={v['input']} cached={v['cached']} hit={hit} zero={v['zero']} output={v['output']} cost={v['cost']:.2f}",
            )
    for key, diff in result["comparisons"].items():
        a, b = diff["all"]["cost"]
        first = diff["turns"][0]
        print(
            key,
            f"cost={a:.2f}->{b:.2f}",
            "delta",
            diff["all"]["cost_delta"],
            "largest change",
            first["turn"],
            first["cost_delta"],
            first["reasons"],
        )
    if result["failures"]:
        sys.exit("\n".join(result["failures"]))


if __name__ == "__main__":
    main()
