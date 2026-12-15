"""Offline tests for accounting and gates. Rows here are not model evidence."""

import copy
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from work_cost import (
    RATES,
    TASKS,
    WINDOW,
    aggregate,
    digest,
    failed_turn,
    measure,
    record,
)
from work_cost_gate import check_report, compare
from work_cost_long import long_tasks
from work_cost_matrix import comparison_summary, matrix

MODEL = "gpt-6.3-astra"


def row(n, view="full"):
    return {
        "id": str(n),
        "input": 100,
        "cached": 80 if n else 0,
        "write": 0,
        "output": 3,
        "reasoning": 2,
        "seed": n == 0,
        "delta": True,
        "matched": 2 if n else 0,
        "stream_complete": True,
        "model": MODEL,
        "retry": False,
        "posture": "work",
        "host": view,
        "schema": view,
        "native": "native",
        "cache_key": "stable",
    }


def report(view="full", mode="work"):
    turns = []
    for i, (label, _, _, ops) in enumerate(TASKS):
        first = row(i, view)
        requests = [first]
        if (mode == "hinted" and not ops) or (mode == "auto" and i < 2):
            if i == 1:
                requests.append(row(90, view))
            first.update(posture="chat", host="none", schema="chat")
        turns.append(
            {
                "label": label,
                "passed": True,
                "replies": 1,
                "total": int(i >= 2),
                "writes": int(i >= 2),
                "observed": [{"op": op, "ok": True} for op in ops],
                "attempts": requests,
            }
        )
    return update(
        {
            "view": view,
            "model": MODEL,
            "rates": list(RATES[MODEL]),
            "mode": mode,
            "window": WINDOW,
            "fixture": digest(TASKS),
            "binary": "revision",
            "route": "same",
            "effort": "high",
            "turns": turns,
            "complete": True,
        }
    )


def update(data):
    data.update(
        aggregate(
            [a for turn in data["turns"] for a in turn["attempts"]], data["rates"]
        )
    )
    return data


class Accounting(unittest.TestCase):
    def test_zero_first_write_and_paid_retry(self):
        first = row(0)
        retry = dict(row(1), input=900, cached=810, write=10, retry=True)
        result = aggregate([first, first, retry], [1, 0.1, 5, 2])
        a, b = result["all"], result["after_first"]
        self.assertEqual((a["hit"], b["hit"]), (0.81, 0.9))
        self.assertEqual((a["requests"], a["retries"], a["zero"]), (2, 1, 1))
        self.assertEqual(a["cost"], 180 + 81 + 6 * 5 + 10 * 2)
        self.assertEqual(b["cost"], 80 + 81 + 3 * 5 + 10 * 2)
        self.assertIsNone(aggregate([first], RATES[MODEL])["after_first"])

    def test_unknown_is_never_free(self):
        self.assertIsNone(
            aggregate([row(1), dict(row(2), missing=True)], RATES[MODEL])["all"]
        )
        for bad in [
            {"cached": 101},
            {"write": 30},
            {"output": -1},
            {"id": ""},
            {"cached": None},
        ]:
            with self.assertRaises(ValueError):
                aggregate([dict(row(1), **bad)], RATES[MODEL])
        with self.assertRaises(ValueError):
            aggregate([row(1), dict(row(1), output=4)], RATES[MODEL])
        with self.assertRaises(ValueError):
            measure([], [row(1)], MODEL)
        with self.assertRaises(ValueError):
            aggregate([row(1)], [1, 0.1, 5, float("nan")])

    def test_controlled_pair_and_history(self):
        base, new = report(), report("discovery")
        self.assertEqual(compare(base, new)["failures"], [])
        later = dict(new, binary="new")
        self.assertEqual(compare(new, later)["failures"], [])
        for change in [
            {"binary": "other"},
            {"route": "unknown"},
            {"registered": True},
            {"rates": [1, 0, 0, 0]},
            {"complete": False},
            {"fixture": "drift"},
            {"mode": "hinted"},
            {"window": 131072},
            {"effort": "low"},
        ]:
            with self.assertRaises(ValueError):
                compare(base, dict(new, **change))

    def test_capability_continuity_and_usage_integrity(self):
        for bad in [
            {"writes": 2},
            {"observed": []},
            {"replies": 2},
            {"passed": False},
        ]:
            case = report()
            case["turns"][2].update(bad)
            with self.assertRaises(ValueError):
                check_report(case)
        for bad in [
            {"id": "0"},
            {"cache_key": "changed"},
            {"schema": "other"},
            {"host": "none"},
            {"posture": "chat"},
            {"stream_complete": False},
            {"output": 5555},
            {"native": "other"},
        ]:
            case = report()
            case["turns"][2]["attempts"][0].update(bad)
            with self.assertRaises(ValueError):
                check_report(case)
        case = report()
        for turn in case["turns"]:
            turn["attempts"][0]["matched"] = 0
        with self.assertRaises(ValueError):
            check_report(case)

    def test_rescue_keeps_its_separate_key_and_all_charges(self):
        case = report("discovery")
        rescue = case["turns"][2]["attempts"][0]
        rescue.update(
            reason="critical_projection", retry=True, delta=False, cache_key="rescue"
        )
        updated = update(case)
        data, _ = check_report(updated)
        self.assertEqual(data["all"]["critical"], 1)
        self.assertEqual(data["all"]["requests"], 6)
        self.assertTrue(compare(report(), updated)["failures"])
        case["turns"][3]["attempts"][0]["cache_key"] = "rescue"
        with self.assertRaises(ValueError):
            check_report(case)

    def test_regression_is_checked_after_first_too(self):
        after = report("discovery")
        after["turns"][0]["attempts"][0]["cached"] = 100
        after["turns"][2]["attempts"][0]["cached"] = 5
        costs = compare(report(), update(after))["failures"]
        self.assertTrue(any("after_first cost" in f for f in costs))
        self.assertTrue(any("after_first cache" in f for f in costs))
        self.assertFalse(any(f.startswith("all ") for f in costs))

    def test_account_for_each_component_and_surface_the_expensive_turn(self):
        before, after = report(), report("discovery")
        r = after["turns"][3]["attempts"][0]
        r.update(
            input=210, cached=140, output=10, write=10, reasoning=9, reason="budget"
        )
        changes = compare(before, update(after))["changes"]
        delta = changes["all"]["cost_delta"]
        self.assertEqual(
            delta, {"uncached": 40, "cached": 3, "output": 35, "write": 10}
        )
        self.assertEqual(
            sum(delta.values()), after["all"]["cost"] - before["all"]["cost"]
        )
        top = changes["turns"][0]
        self.assertEqual(top["turn"], TASKS[3][0])
        self.assertEqual(top["cost_delta"], 88)
        self.assertEqual(top["reasons"][1], ["budget"])

    def test_one_lost_seed_or_missing_route_is_detected(self):
        for bad in [
            {"reason": "reuse", "matched": 1},
            {"reason": "append_mind", "matched": 0},
            {"cache_key": digest(None)},
        ]:
            bad_case = report()
            bad_case["turns"][3]["attempts"][0].update(bad)
            with self.assertRaises(ValueError):
                check_report(bad_case)

    def test_previous_release_catches_a_common_regression(self):
        with TemporaryDirectory() as temp:
            baseline, current = [Path(temp) / p for p in ("base", "candidate")]
            for directory in (baseline, current):
                directory.mkdir()
            for view, mode in [
                ("full", "work"),
                ("full", "auto"),
                ("full", "hinted"),
                ("discovery", "work"),
                ("discovery", "hinted"),
                ("discovery", "auto"),
            ]:
                name = f"{MODEL}-apps-{view}-{mode}.json"
                old = report(view, mode)
                record(baseline / name, old)
                trial = copy.deepcopy(old)
                trial["turns"][2]["attempts"][0]["input"] = 260
                record(current / name, update(trial))
            self.assertFalse(matrix([MODEL], current)["failures"])
            failures = matrix([MODEL], current, baseline=baseline)["failures"]
            self.assertTrue(
                any("/historical" in f and "input grew" in f for f in failures)
            )
            (current / name).unlink()
            self.assertTrue(matrix([MODEL], current)["failures"])

    def test_failed_turn_preserves_paid_usage_without_claiming_a_total(self):
        part = failed_turn(
            "audit", [row(0), row(1), {"stream_complete": False}], TimeoutError()
        )
        self.assertEqual(part["observed_requests"], 3)
        self.assertEqual(part["unverified_requests"], 1)
        self.assertEqual(
            part["known_usage"], {"input": 200, "cached": 80, "output": 6, "write": 0}
        )
        self.assertNotIn("cost", part)

    def test_live_and_offline_use_the_same_serialized_receipts(self):
        def capture(_bin, model, view, mode, path, _tasks):
            data = report(view, mode)
            data["rates"] = RATES[model]
            record(path, data)
            return data

        with (
            TemporaryDirectory() as tmp,
            patch.dict(
                "os.environ",
                MORPHZ_EVAL_KEY="fixture",
                MORPHZ_EVAL_BASE_URL="http://localhost",
            ),
            patch("work_cost_matrix.run", capture),
        ):
            root = Path(tmp) / "cells"
            live = matrix([MODEL], root, binary=Path(__file__))
            self.assertFalse(live["failures"])
            self.assertEqual(len(live["cells"]), 6)
            self.assertEqual(len(live["comparisons"]), 3)
            self.assertEqual(live, matrix([MODEL], root))
            preview = "\n".join(comparison_summary(live))
            self.assertIn("Passed all 6", preview)
            self.assertIn("Paired checks only", preview)
            self.assertIn("Cost after first", preview)
            live["failures"].append("arbitrary exception from provider")
            preview = "\n".join(comparison_summary(live))
            self.assertIn("Failed checks", preview)
            self.assertNotIn("arbitrary exception", preview)

    def test_live_component_drift_is_blocking(self):
        with TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            for view, mode in [
                ("full", "work"),
                ("full", "auto"),
                ("full", "hinted"),
                ("discovery", "work"),
                ("discovery", "hinted"),
                ("discovery", "auto"),
            ]:
                body = report(view, mode)
                if mode == "auto":
                    for t in body["turns"]:
                        for a in t["attempts"]:
                            if a["posture"] == "work":
                                a["schema"] = "changed"
                record(tmp / f"{MODEL}-apps-{view}-{mode}.json", body)
            self.assertTrue(
                any(
                    "between cells" in error
                    for error in matrix([MODEL], tmp)["failures"]
                )
            )

    def test_long_fixture_is_pinned_and_contains_corrections(self):
        tasks = long_tasks()
        self.assertEqual(len(tasks), 37)
        self.assertEqual(sum("补充复核" in t[1] for t in tasks), 2)
        self.assertIn("审计收尾", tasks[-1][1])


if __name__ == "__main__":
    unittest.main()
