import copy
import json
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path

from work_cost_autonomy import (
    CRISIS,
    LOCAL,
    NEUTRAL,
    ORDER,
    PHASE,
    PROTOCOL,
    SKIP,
    SYSTEM,
    treatment,
)
from work_cost_autonomy_report import score, validate
from work_cost_urgent import evidence, split_events


def message(urgent):
    phase = (
        "(runtime-directive (kind critical-maintenance) "
        + CRISIS
        + " "
        + PHASE[0][0].replace(NEUTRAL, ORDER)
        + PHASE[1][0]
        + ")"
    )
    return {
        "input": [
            {"role": "system", "content": LOCAL + " ".join(a for a, _ in SYSTEM)},
            {
                "role": "user",
                "content": [
                    {"text": "The Runtime provides " + " ".join(a for a, _ in PROTOCOL)}
                ],
            },
            {"role": "user", "content": [{"text": "current evidence"}]},
            {"role": "user", "content": [{"text": phase if urgent else "normal"}]},
        ],
        "tools": [
            {
                "name": "context_tx",
                "description": "atomic." + SKIP,
                "parameters": {"argument": "test"},
            }
        ],
        "prompt_cache_key": "only-test",
    }


class Treatments(unittest.TestCase):
    def test_b_has_no_exposure_without_crisis(self):
        q = message(False)
        for arm in "AB":
            meta = {}
            self.assertEqual(treatment(q, arm, meta), q)
            self.assertFalse(meta["changed"])

    def test_interventions_preserve_input_and_tool_contract(self):
        q = message(True)
        before = copy.deepcopy(q)
        a, b, c, d = [treatment(q, arm, {}) for arm in "ABCD"]
        self.assertEqual(before, q)
        self.assertEqual(a, q)
        self.assertEqual(a["input"][:-1], b["input"][:-1])
        self.assertIn(NEUTRAL, b["input"][-1]["content"][0]["text"])
        self.assertEqual(b["input"][1:], c["input"][1:])
        self.assertNotIn(SKIP, c["tools"][0]["description"])
        self.assertEqual(c["tools"], d["tools"])
        self.assertEqual(a["tools"][0]["parameters"], d["tools"][0]["parameters"])
        for out in (b, c, d):
            self.assertEqual(q["input"][2], out["input"][2])
            self.assertEqual(q["prompt_cache_key"], out["prompt_cache_key"])
            self.assertNotIn(ORDER, str(out))
        self.assertIn("at critical recover capacity before external work", str(d))
        self.assertNotIn("Never maintain for size alone", str(d))

    def test_template_drift_rejected(self):
        q = message(True)
        q["input"][1]["content"][0]["text"] += PROTOCOL[1][0]
        with self.assertRaisesRegex(ValueError, "template drift"):
            treatment(q, "D", {})

    def test_intake_rejects_billed_request(self):
        p = {
            "model_attempt_id": "stub",
            "usage": {"input_tokens": 20, "output_tokens": 0},
            "cache_wire": {"request": "x"},
        }
        w = [{"typed": True, "received": {"request": "x"}}, {}]
        with self.assertRaisesRegex(ValueError, "intake accounting"):
            split_events([("runtime/model_usage", p)] * 2, w)


class Measurements(unittest.TestCase):
    def test_same_source_after_retirement_is_not_always_the_same_page(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("create table events(topic,id,payload,session_id)")

            def page(n, ref, end, session="s"):
                data = {
                    "tool_name": "recall",
                    "tool_status": "success",
                    "recall_page": {"id": ref, "start": 0, "end": end},
                }
                db.execute(
                    "insert into events values('chat/tool_output',?,?,?)",
                    (n, json.dumps(data), session),
                )

            page("a", "@e1", 12584)
            page("b", "@e1", 12584)
            db.execute(
                "insert into events values('chat/context_tx_committed','tx',?,'s')",
                (json.dumps({"changes": [{"operation": "retire", "target": "a"}]}),),
            )
            page("c", "@e1", 4000)
            page("d", "@e1", 12584, "other")
            page("e", "@e1", 12584)
            self.assertEqual(
                evidence(db, 0, "s", ["@e1"]),
                {
                    "delivered": 1,
                    "cleared": 1,
                    "calls": 3,
                    "same_source": 3,
                    "after_removal": 2,
                    "same_range_after_removal": 1,
                },
            )

    def test_cost_includes_zero_and_drops_one_first_per_task(self):
        def study(prefix):
            rows = [
                {
                    "input": n,
                    "cached": h,
                    "write": 0,
                    "output": 2,
                    "receipt": prefix + str(n),
                    "ops": {},
                    "emergency": False,
                }
                for n, h in [(100, 0), (200, 150)]
            ]
            return {
                "model": "gpt-6.3-astra",
                "turns": [{"correct": True, "delivered": 1, "pages": {}, "rows": rows}],
            }

        _, full, tail = score([study("x"), study("y")])
        self.assertEqual((full["requests"], full["hit"], full["cost"]), (4, 0.5, 355))
        self.assertEqual((tail["requests"], tail["hit"], tail["cost"]), (2, 0.75, 135))


class PublishedStudy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = json.loads(
            (
                Path(__file__).resolve().parents[2]
                / "docs/architecture/long_term_maintenance_stage3.json"
            ).read_text()
        )

    def test_complete_evidence(self):
        validate(self.data)
        with self.assertRaisesRegex(ValueError, "unpaired studies"):
            validate(self.data[:-1])

    def test_failed_answers_still_count_toward_usage(self):
        group = [
            d for d in self.data if d["model"] == "deepseek-flash" and d["arm"] == "B"
        ]
        c, all_requests, tail = score(group)
        self.assertEqual((c["correct"], c["turns"], c["answers"]), (27, 29, 29))
        self.assertEqual((all_requests["requests"], tail["requests"]), (48, 44))
        self.assertEqual((c["after_removal"], c["same_range_after_removal"]), (4, 0))
        self.assertAlmostEqual(all_requests["cost"], 2312082.32)
        self.assertAlmostEqual(tail["cost"], 1714794.84)

    def test_duplicate_physical_attempt(self):
        d = copy.deepcopy(self.data)
        t = d[0]["turns"][0]
        t["rows"].append(t["rows"][0])
        with self.assertRaisesRegex(ValueError, "duplicate request"):
            validate(d)

    def test_incomplete_intake(self):
        d = copy.deepcopy(self.data)
        row = next(s for s in d if s["scenario"] == "IMI")["turns"][0]["rows"][0]
        row["codes"][0] = 2
        with self.assertRaisesRegex(ValueError, "initial evidence"):
            validate(d)

    def test_wrong_ablation(self):
        d = copy.deepcopy(self.data)
        row = d[0]["turns"][0]["rows"][0]
        row["changed"] = not row["changed"]
        with self.assertRaisesRegex(ValueError, "wrong intervention"):
            validate(d)
