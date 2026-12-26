import copy
import json
import unittest
from contextlib import redirect_stdout
from io import StringIO

from work_cost import received
from work_cost_feedback_report import check_signals, metrics
from work_cost_layout import Layout, fact, measure
from work_cost_layout_report import (
    PREVIOUS,
    budget,
    layout_signal,
    paired,
    report,
    validate,
)


def request(*messages):
    return {
        "input": [
            {"role": "system", "content": "sys"},
            *[
                {
                    "role": "user",
                    "content": [{"type": "input_text", "text": part} for part in parts],
                }
                for parts in messages
            ],
        ],
        "tools": [{"name": "context_tx"}],
    }


class LayoutTests(unittest.TestCase):
    def test_order_across_splits_and_quoted_payload(self):
        q = request(
            [
                'Header (context (protocol (layout-contract "inbox mind")) (mind (frame "a \\" (in'
            ],
            [
                'box) b")) (inbox (entry "quoted (kernel)"))',
                " (observation-state) (kernel (space-estimate (mind 20) (inbox 30))))",
            ],
            ["\n(context-delta (operation append-mind))\n(input-step a)"],
            ["\n(context-delta (operation append-inbox-observation))\n(tool-step t)"],
        )
        before = copy.deepcopy(q)
        view = measure(q, len)
        self.assertEqual(q, before)
        self.assertEqual(
            [b[:3] for b in view["blocks"]],
            [
                ["system", 1, 1],
                ["protocol+profile", 2, 2],
                ["mind", 2, 3],
                ["inbox", 3, 3],
                ["seed-state", 3, 3],
                ["delta-history", 4, 5],
                ["status", 5, 5],
            ],
        )
        size = sum(len(p["text"]) for msg in q["input"][1:] for p in msg["content"])
        self.assertEqual(sum(b[3] for b in view["blocks"]), size + 3)
        self.assertNotIn("quoted", fact(view))
        self.assertIn("mind m2-3", fact(view))

    def test_inbox_first_without_reordering_or_fake_delta(self):
        q = request(
            [
                "(context (protocol (version 35)) (inbox) (observation-state) (mind) (kernel))"
            ]
        )
        blocks = measure(q, len)["blocks"]
        self.assertEqual(
            [b[0] for b in blocks],
            ["system", "protocol+profile", "inbox", "seed-state", "mind", "seed-state"],
        )

    def test_invalid_shape_fails_closed(self):
        q = request(["(context (protocol (version 35)) (mind) (inbox)"])
        with self.assertRaisesRegex(ValueError, "unbalanced"):
            measure(q, len)
        q["input"][1]["content"][0]["type"] = "input_image"
        with self.assertRaisesRegex(ValueError, "non-text"):
            measure(q, len)

    def test_full_d_prefix_is_checked_at_send(self):
        q = request(["(context (protocol (version 35)) (mind) (inbox) (kernel))"])
        q.update(prompt_cache_key="test")
        before = received(q)
        changed = copy.deepcopy(q)
        changed["input"][1]["content"][0]["text"] += "!"
        changed["input"].append({"role": "user", "content": "layout"})
        wire = [
            {
                "received": before,
                "original": before,
                "study_wire": received(changed),
                "feedback": "test",
                "before_feedback": before["request"],
            }
        ]
        # Receipt validation is independent of the live tokenizer.
        layout = Layout.__new__(Layout)
        layout.arm = "G"
        with self.assertRaisesRegex(ValueError, "must not rewrite"):
            layout.record(
                [
                    (
                        "runtime/model_usage",
                        {"model_attempt_id": "test", "cache_wire": before},
                    )
                ],
                [{"receipt": before["request"]}],
                wire,
                [],
                "",
            )


class PublishedLayout(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = json.loads(
            PREVIOUS.with_name("long_term_maintenance_stage5.json").read_text()
        )

    def test_validate(self):
        validate(self.data)

    def test_missing_control(self):
        with self.assertRaisesRegex(ValueError, "unpaired studies"):
            validate(self.data[1:])

    def test_exposure_from_first_paid_request(self):
        for d in self.data:
            c, b, t = metrics([d])
            self.assertEqual(c["rate"], 0)
            first = d["turns"][0]["rows"][0]
            self.assertEqual(b["input"] - t["input"], first["input"])
            for turn in d["turns"]:
                for r in turn["rows"]:
                    self.assertEqual(r["unchanged_items"], r["layout"]["items"])
                    self.assertEqual(bool(r["feedback"]), d["arm"] == "G")

    def test_signal_detects_wrong_bounds(self):
        d = copy.deepcopy(next(x for x in self.data if x["arm"] == "G"))
        row = d["turns"][0]["rows"][0]
        row["layout"]["blocks"][-1][3] += 1
        with self.assertRaisesRegex(ValueError, "unexpected cache signal"):
            check_signals(d, layout_signal)

    def test_detect_missing_message(self):
        d = copy.deepcopy(self.data[0])
        d["turns"][0]["rows"][0]["unchanged_items"] -= 1
        with self.assertRaisesRegex(ValueError, "does not cover"):
            check_signals(d, layout_signal)

    def test_reused_d_receipt(self):
        old = json.loads(PREVIOUS.read_text())
        d = copy.deepcopy(self.data)
        d[0]["turns"][0]["rows"][0]["receipt"] = old[0]["turns"][0]["rows"][0][
            "receipt"
        ]
        with self.assertRaisesRegex(ValueError, "recycled measurement"):
            validate(d)

    def test_capped_streams_only_in_observed_bill(self):
        stopped = next(s for s in self.data if not s["complete"])
        matching = [
            s
            for s in self.data
            if s["model"] == stopped["model"] and s["scenario"] == stopped["scenario"]
        ]
        self.assertEqual(len(matching), 2)
        self.assertTrue(
            all(len(s["turns"]) == len(stopped["turns"]) for s in paired(matching))
        )
        actual = budget([stopped])
        completed = metrics([stopped])[1]
        self.assertEqual(actual["requests"] - completed["requests"], 10)
        for k in ("input", "cached", "output"):
            self.assertEqual(
                actual[k] - completed[k], stopped["failed"]["known_usage"][k]
            )

    def test_observed_counts_unfinished_and_unstarted_turns(self):
        text = StringIO()
        with redirect_stdout(text):
            report(self.data)
        self.assertIn("deepseek-flash all D 27/29 27 audit-13 47 ", text.getvalue())
        self.assertIn("deepseek-flash all D 27/27 0 37 ", text.getvalue())

    def test_reject_unbilled_stream_on_stop(self):
        data = copy.deepcopy(self.data)
        stopped = next(s for s in data if not s["complete"])
        stopped["failed"]["wire"][-1]["stream_complete"] = False
        with self.assertRaisesRegex(ValueError, "invalid stopped request"):
            validate(data)

    def test_reject_wrong_stop_label(self):
        data = copy.deepcopy(self.data)
        stopped = next(s for s in data if not s["complete"])
        stopped["failed"]["label"] = "cross"
        with self.assertRaisesRegex(ValueError, "wrong stopping point"):
            validate(data)
