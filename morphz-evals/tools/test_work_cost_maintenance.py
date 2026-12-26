"""Unittest logical demand, censored work intervals and durable review fences."""

import sqlite3
import tempfile
import unittest
from contextlib import closing
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from work_cost_maintenance import Space, Watch, evaluate
from work_cost_wire import output_item
from work_cost_worker import (
    MODEL,
    Claim,
    buffered,
    final_stream,
    proposal,
    review_template,
)


class Demand(unittest.TestCase):
    def test_pressure_sources(self):
        self.assertEqual(Space(175, 209, 200, 230).source(), "encoding")
        self.assertEqual(Space(175, 180, 200, 230).source(), "room")
        full = Space(221, 218, 200, 230)
        parts = {"total": 221, "inbox": 15, "mind": 172, "protected": 92}
        self.assertEqual(full.source(), "unattributed")
        self.assertEqual(full.source(**parts), "review_mind")
        for change, reason in [
            ({"inbox": 31}, "review_inbox"),
            ({"protected": 171}, "insufficient_scope"),
            ({"mind": 251}, "unattributed"),
            ({"total": 210}, "incomparable"),
            ({"partial": True}, "incomplete"),
        ]:
            self.assertEqual(full.source(**(parts | change)), reason)
        self.assertIsNone(full.forecast(0))
        self.assertIsNone(full.forecast(-1))
        self.assertEqual(full.forecast(4), 3)

    def test_no_demand_from_one_spike_or_duplicate(self):
        m = Watch()
        normal = Space(120, 120, 200, 230)
        full = Space(221, 218, 200, 230)
        parts = {"total": 221, "inbox": 15, "mind": 172, "protected": 92}
        self.assertEqual(m.observe(1, full, **parts), "watch")
        self.assertEqual(m.observe(1, full, **parts), "duplicate")
        self.assertEqual(m.observe(2, normal), "room")
        self.assertEqual(m.observe(3, full, **parts), "watch")
        self.assertEqual(m.observe(4, full, **parts), "review_mind")
        self.assertEqual(m.observe(5, full, **(parts | {"inbox": 38})), "review_inbox")
        self.assertEqual(m.observe(6, full, **parts), "watch")

    def test_separate_readers_and_censor(self):
        def event(n, v, role=None, tx=False, business=False, route="x"):
            return (
                n,
                (
                    route,
                    v,
                    Space(221, 218, 200, 230),
                    role,
                    (n + 1, v + 1, 12) if tx else None,
                    business,
                    217,
                    0,
                    {},
                ),
            )

        r = evaluate(
            {
                ("one", "job"): [
                    event(1, 1, "owner", True),
                    event(3, 2, "peer"),
                    event(5, 2, business=True),
                    event(7, 2, "critical", True),
                    event(9, 3, "owner", True),
                    event(11, 4),
                ],
                ("two", "job"): [event(1, 1, "owner", True), event(3, 3, "owner")],
                ("three", "job"): [event(1, 1, "owner", True), event(3, 2, route="y")],
                ("four", "job"): [
                    event(1, 1, "owner", True),
                    event(3, 2),
                    event(5, 3, "owner"),
                ],
            }
        )
        self.assertEqual(r["counts"]["requests"], 13)
        self.assertEqual(r["counts"]["cached"], 0)
        self.assertEqual(r["counts"]["capacity_commits"], 6)
        self.assertEqual(r["counts"]["intervening_version_or_overlap"], 1)
        self.assertEqual(r["counts"]["no_comparable_followup"], 1)
        self.assertEqual(r["counts"]["censored_before_next_assignment"], 2)
        self.assertEqual(r["closed"]["watch"]["median_steps"], 1)
        self.assertEqual(r["closed"]["unattributed"]["no_work"], 1)
        # This flag follows a productive interval. A future stall is unavailable
        # to the predictor when it decides whether to nominate another review.
        self.assertEqual(r["also_require_previous_stall"]["other_empty"], 1)
        self.assertEqual(r["flag_after_next_capacity_commit"], {"unattributed": 1})

    def test_clears_on_next_normal_maintenance(self):
        def check(seq, version, high=True):
            level = 221 if high else 130
            return seq, (
                "route",
                version,
                Space(level, level, 200, 230),
                "owner" if high else None,
                (seq + 1, version + 1, 5) if high else None,
                False,
                level,
                0,
                {},
            )

        rows = [check(1, 1), check(3, 2), check(5, 3), check(7, 4, False)]
        result = evaluate({("reader", "work"): rows})
        self.assertEqual(result["also_require_previous_stall"]["flag_empty"], 1)
        self.assertEqual(result["flag_after_next_capacity_commit"], {"room": 1})
        cut = evaluate({("reader", "work"): rows[:-1] + [check(7, 5, False)]})
        self.assertEqual(cut["flag_after_next_capacity_commit"], {})


class Boundaries(unittest.TestCase):
    def test_only_one_complete_response_can_be_staged(self):
        reply = {
            "id": "test",
            "model": MODEL,
            "status": "completed",
            "output": [output_item("SKIP", 1)],
            "usage": {
                "input_tokens": 120,
                "output_tokens": 4,
                "input_tokens_details": {"cached_tokens": 90},
            },
        }
        stream = final_stream(reply)
        stream.status = 200
        meta = {}
        self.assertEqual(buffered(stream, meta), reply)
        self.assertEqual((meta["input"], meta["cached"], meta["output"]), (120, 90, 4))
        for code, body in [
            (503, stream.getvalue()),
            (200, b""),
            (200, 2 * stream.getvalue()),
            (200, final_stream(reply | {"status": "incomplete"}).getvalue()),
        ]:
            with self.subTest(status=code), self.assertRaises(ValueError):
                response = BytesIO(body)
                response.status = code
                buffered(response, {})

    def test_single_and_expiry(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "test.sqlite"
            with patch("work_cost_worker.time.time", return_value=100):
                first = Claim(path, "one", "v1")
                Claim(path, "two", "v1")
                with self.assertRaises(sqlite3.IntegrityError):
                    Claim(path, "one", "another")
                self.assertTrue(first.step("working", "prepared"))
            with patch("work_cost_worker.time.time", return_value=300):
                new = Claim(path, "one", "v2")
                self.assertFalse(first.step("prepared", "sending", root="r"))
                self.assertTrue(new.step("working", "prepared"))
                self.assertTrue(new.step("prepared", "sending", root="new"))
            with self.assertRaises(sqlite3.IntegrityError):
                Claim(path, "one", "v3")
            self.assertFalse(new.step("prepared", "sending", root="later"))
            with closing(sqlite3.connect(":memory:")) as db:
                db.execute(
                    "CREATE TABLE events(session_id,root_turn_id,context_id,topic,payload)"
                )
                self.assertEqual(
                    Claim.reconcile(path, new.owner, db, "s")[0], "sending"
                )
                self.assertTrue(new.step("sending", "skipped"))
            with self.assertRaises(sqlite3.IntegrityError):
                Claim(path, "one", "v2")

    def test_skips_and_scope(self):
        template = review_template(1, ["report1", "report2"])
        self.assertEqual(proposal([output_item("SKIP", 1)], template), "skip")

        def check(tx, tool="context_tx"):
            return proposal(
                [
                    output_item(
                        (tool, {"transaction": tx, "on_success": {"reply": "OK"}}), 1
                    )
                ],
                template,
            )

        self.assertEqual(check(template.replace("SUMMARY", "safe note")), "merge")
        for tx in (
            template + " (retire private)",
            template.replace("SUMMARY", '")) (retire private) ("'),
            template.replace("report1", "report3"),
            template.replace("version 1", "version 2"),
        ):
            with self.assertRaises(ValueError):
                check(tx)
        with self.assertRaises(ValueError):
            check(template, "read")


if __name__ == "__main__":
    unittest.main()
