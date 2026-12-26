import copy
import json
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import received
from work_cost_feedback import Feedback, append_fact, fact
from work_cost_feedback_report import check_signals, metrics, validate


class FeedbackTests(unittest.TestCase):
    def test_no_feedback_without_prior_usage(self):
        for arm in "DEF":
            self.assertIsNone(fact(arm, [], None))

    def test_only_input_weighted_rate_in_e_with_zero_hit(self):
        history = [(100, 0), (900, 900)]
        self.assertIsNone(fact("D", history, "retired"))
        self.assertEqual(
            fact("E", history, "retired"), "(cache (recent-hit-rate 90.00%))"
        )
        self.assertEqual(fact("E", history, None), fact("F", history, None))
        self.assertEqual(
            fact("F", history, "retired"),
            "(cache (recent-hit-rate 90.00%) (last-seed-rebuild retired))",
        )
        self.assertEqual(fact("E", [(150, 0)], None), "(cache (recent-hit-rate 0.00%))")
        for invalid in [[(0, 0)], [(5, 6)], [(4, 3)] * 6]:
            with self.assertRaisesRegex(ValueError, "bad window"):
                fact("E", invalid, None)
        with self.assertRaisesRegex(ValueError, "invalid reason"):
            fact("F", history, 'untrusted) (text "continue")')

    def test_status_is_last_and_preserves_all_message_boundaries(self):
        request = {
            "input": [
                {"role": "system", "content": "same"},
                {"role": "user", "content": [{"type": "input_text", "text": "latest"}]},
            ],
            "tools": [{"name": "context_tx"}],
            "prompt_cache_key": "fixture",
        }
        prior = copy.deepcopy(request)
        note = fact("E", [(100, 73)], None)
        self.assertEqual(append_fact(request, None), request)
        changed = append_fact(request, note)
        self.assertEqual(prior, request)
        self.assertEqual(prior["input"], changed["input"][:-1])
        self.assertEqual(changed["input"][-1]["content"][0]["text"], note)
        self.assertEqual(
            received(request)["prefixes"], received(changed)["prefixes"][:-1]
        )
        self.assertEqual(
            received(request)["properties"], received(changed)["properties"]
        )

    def test_previous_receipt_is_matched_across_intervening_script(self):
        with TemporaryDirectory() as temp:
            meter = Feedback("F")
            meter.bind(Path(temp), {})
            with closing(sqlite3.connect(Path(temp) / "eval.sqlite")) as db:
                db.executescript("""CREATE TABLE events(topic,payload);
                CREATE INDEX idx_events_topic ON events(topic);""")

                def event(identity, total, hit, reason):
                    p = {
                        "cache_wire": {"request": identity},
                        "usage": {"input_tokens": total, "cached_input_tokens": hit},
                        "context_shadow": {
                            "view": {
                                "new_seed": reason
                                not in ("reuse", "critical_projection"),
                                "delta_reason": reason,
                            }
                        },
                    }
                    db.execute(
                        "INSERT INTO events VALUES('runtime/model_usage',?)",
                        (json.dumps(p),),
                    )
                    db.commit()

                for i, reason in enumerate(
                    [
                        "initial",
                        "retired",
                        "critical_projection",
                        "reuse",
                        "reuse",
                        "reuse",
                    ]
                ):
                    event(str(i), 100, i * 10, reason)
                    event("script", 0, 0, "ignored")
                    meter.previous = {
                        "stream_complete": True,
                        "received": {"request": str(i)},
                        "input": 100,
                        "cached": i * 10,
                    }
                    meter.observe_previous()
                    self.assertEqual(meter.rebuild, "retired" if i else None)
                self.assertEqual(
                    list(meter.history), [(100, n) for n in (10, 20, 30, 40, 50)]
                )
                meter.previous["cached"] = 0
                with self.assertRaisesRegex(ValueError, "invalid preceding usage"):
                    meter.observe_previous()
                meter.previous["received"]["request"] = "absent"
                with self.assertRaisesRegex(ValueError, "cannot verify"):
                    meter.observe_previous()


class PublishedFeedback(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = json.loads(
            (
                Path(__file__).resolve().parents[2]
                / "docs/architecture/long_term_maintenance_stage4.json"
            ).read_text()
        )

    def test_validate(self):
        validate(self.data)

    def test_missing_arm(self):
        with self.assertRaisesRegex(ValueError, "unpaired studies"):
            validate(self.data[:-1])

    def test_future_usage_leak(self):
        d = copy.deepcopy(next(s for s in self.data if s["arm"] == "F"))
        d["turns"][0]["rows"][0]["feedback"] = "(cache (recent-hit-rate 99.00%))"
        with self.assertRaisesRegex(ValueError, "unexpected cache signal"):
            check_signals(d)

    def test_wrong_prior_rebuild(self):
        d = copy.deepcopy(
            next(
                s
                for s in self.data
                if s["arm"] == "F"
                and s["scenario"] == "audit"
                and s["model"] == "deepseek-flash"
            )
        )
        r = next(
            r
            for t in d["turns"]
            for r in t["rows"]
            if "last-seed-rebuild" in (r["feedback"] or "")
        )
        r["feedback"] = r["feedback"].split(" (last-seed-rebuild")[0] + ")"
        with self.assertRaisesRegex(ValueError, "unexpected cache signal"):
            check_signals(d)

    def test_mixed_groups_cannot_be_priced_as_one(self):
        with self.assertRaisesRegex(ValueError, "mixed arms"):
            metrics(
                [
                    next(
                        d
                        for d in self.data
                        if d["arm"] == a and d["model"] == "deepseek-flash"
                    )
                    for a in "DE"
                ]
            )

    def test_unanswered_turn_stays_in_cost_and_accuracy(self):
        d = next(s for s in self.data if any(t["delivered"] == 0 for t in s["turns"]))
        c, bill, tail = metrics([d])
        rows = [r for t in d["turns"] for r in t["rows"]]
        self.assertLess(c["correct"], c["turns"])
        self.assertEqual(bill["input"], sum(r["input"] for r in rows))
        self.assertEqual(tail["input"], bill["input"] - rows[0]["input"])

    def test_rebuild_exposure_requires_signal_at_decision_time(self):
        for s in self.data:
            if s["arm"] != "F" or s["scenario"] not in ("MIM", "IMI"):
                continue
            c, _, _ = metrics([s])
            self.assertGreater(c["explanation"], 0)
            self.assertEqual(c["urgent"], 3)
            self.assertEqual(c["urgent_rate"], 2)
            self.assertEqual(c["urgent_explanation"], 0)

    def test_answer_cannot_pass_without_required_read(self):
        d = copy.deepcopy(next(s for s in self.data if s["scenario"] == "join"))
        turn = next(
            t for t in d["turns"] if t["task"].startswith("wave") and t["correct"]
        )
        turn["pages"].pop("reads")
        with self.assertRaisesRegex(ValueError, "inconsistent answer or read result"):
            check_signals(d)
