"""No provider, running service, or user database required."""

import json
import sqlite3
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path

from work_cost import RATES
from work_cost_maintenance import Space, evaluate
from work_cost_retire_contract import (
    CANDIDATE,
    ORIGINAL,
    PREFIX,
    assert_history,
    project,
)
from work_cost_retirements import category, history, repeat_pages
from work_cost_stage2 import check_peer_edits, verify

MODEL = "gpt-6.3-astra"
LANE = ("session", "thread", 1, "root")


def usage(seq, group="normal", lane=LANE):
    return {
        "id": seq,
        "seq": seq,
        "group": group,
        "lane": lane,
        "input": 100,
        "cached": 60,
        "output": 3,
        "write": 0,
    }


def page(seq, attempt, source="a", end=5, lane=LANE):
    span = json.dumps({"id": source, "start": 0, "end": end})
    return seq, attempt, *lane, seq, span, seq > 5


class PublishedStudy(unittest.TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[2]
        self.data = json.loads(
            (root / "docs/architecture/long_term_maintenance_stage2.json").read_text()
        )

    def test_balanced_report_and_unverified_seed(self):
        with redirect_stdout(StringIO()):
            verify(self.data)
            self.data["contracts"][0]["verified_seed"] = False
            with self.assertRaisesRegex(ValueError, "invalid continuation"):
                verify(self.data)

    def test_must_rebuild_when_file_was_in_prior_delta(self):
        pair = self.data["peer_edits"]
        row = next(r for r in pair["candidate"] if r["visible"])
        row.update(matched=row["stable"], reason="append_mind")
        with self.assertRaisesRegex(ValueError, "peer prefix mismatch"):
            check_peer_edits(pair)


class Retirement(unittest.TestCase):
    def test_no_assignment_is_not_proof_of_normal_load(self):
        v = {"full": 99, "encoded": 87}
        self.assertEqual(category(v, 100), "normal")
        self.assertEqual(category(v, 99), "unassigned_high")
        self.assertEqual(category(v | {"encoded": 110}, 100), "unassigned_high")
        self.assertEqual(category({}, 100), "missing")
        self.assertEqual(category(v | {"maintenance_assignment": "peer"}, 100), "peer")

    def test_exact_page_retired_and_read_again(self):
        attempts = {
            1: usage(1),
            4: usage(4, "owner"),
            5: usage(5, "critical"),
            7: usage(7),
        }
        rows = [page(2, 1), page(3, 1, "b"), page(8, 7), page(9, 7, "b")]
        result = repeat_pages(rows, attempts, {2: (6, 5), 3: (6, 5)}, RATES[MODEL])
        self.assertEqual(result["pages"]["after_retire"], 2)
        self.assertEqual(result["pages"]["with_prior_hint"], 2)
        self.assertEqual(result["pages"]["same_reader"], 2)
        self.assertEqual(result["involved"]["requests"], 2)
        self.assertEqual(result["involved"]["cost"], 116)
        cohort = result["opportunities"]["first"]
        self.assertEqual(cohort["page_checks"], 4)
        self.assertEqual(cohort["removed_then_recalled"], 2)
        self.assertEqual(cohort["at_first_check"], 0)
        for rank in result["recent"].values():
            self.assertEqual(
                rank, {"checks": 2, "removed": 1, "removed_then_recalled": 1}
            )

    def test_rank_uses_only_previous_active_deliveries(self):
        attempts = {
            1: usage(1),
            5: usage(5, "owner"),
            7: usage(7, "critical"),
            10: usage(10),
        }
        rows = [page(2, 1), page(3, 1, "b"), page(4, 1, "c"), page(11, 10)]
        stats = repeat_pages(rows, attempts, {4: (6, 5), 2: (9, 7)}, RATES[MODEL])
        # At the second decision the newest page has gone and the oldest
        # becomes second. The future repeat itself was not a candidate.
        self.assertEqual(stats["recent"]["latest"]["removed_then_recalled"], 0)
        self.assertEqual(stats["recent"]["second"]["removed_then_recalled"], 1)
        self.assertEqual(stats["recent"]["latest"]["checks"], 2)

    def test_late_commit_incomplete_range_and_other_reader(self):
        other = (*LANE[:2], 2, LANE[-1])
        attempts = {
            1: usage(1),
            3: usage(3, "critical"),
            4: usage(4),
            7: usage(7, lane=other),
        }
        rows = [
            page(2, 1),
            page(6, 4),
            page(8, 7, lane=other),
            page(9, 7, end=6, lane=other),
            page(10, 7, lane=(*LANE[:3], None)),
        ]
        result = repeat_pages(rows, attempts, {2: (5, 3)}, RATES[MODEL])
        self.assertEqual(result["pages"]["incomplete"], 1)
        self.assertEqual(result["pages"]["exact_repeat"], 1)
        self.assertEqual(result["pages"]["after_retire"], 0)
        self.assertIsNone(result["involved"])

    def test_missing_prior_usage_charges_only_observed_attempt(self):
        result = repeat_pages(
            [page(2, 1), page(6, 5)],
            {1: usage(1), 5: usage(5)},
            {2: (4, 3)},
            RATES[MODEL],
        )
        self.assertEqual(result["pages"]["retired_outside_sample"], 1)
        self.assertEqual(result["involved"]["requests"], 1)

    def test_committed_target_and_rebuild_with_indexed_window(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("""
          CREATE TABLE events(id TEXT PRIMARY KEY, context_id,topic,timestamp,session_id,thread_id,root_turn_id,payload);
          CREATE INDEX idx_events_context_topic_time ON events(context_id,topic,timestamp);
        """)

        def add(key, topic, aid, **kwargs):
            db.execute(
                "INSERT INTO events VALUES (?, 'c', ?, ?, 's', 't', 'r', ?)",
                (key, topic, key, json.dumps(dict(model_attempt_id=aid, **kwargs))),
            )

        def request(key, reason, model=MODEL):
            add(
                key,
                "runtime/model_usage",
                key,
                model=model,
                effective_reasoning_effort="high",
                thread_generation=1,
                thread_kind="main",
                principal_id="p",
                model_route_id="route",
                context_token_budget={
                    "effective_hard_token_limit": 262144,
                    "soft_token_limit": 200,
                },
                context_shadow={
                    "view": {
                        "full": 130,
                        "encoded": 130,
                        "work": True,
                        "new_seed": True,
                        "delta_reason": reason,
                    }
                },
                usage={
                    "input_tokens": 100,
                    "cached_input_tokens": 60,
                    "output_tokens": 3,
                },
            )

        add("0", "chat/user_message", None)
        request("1", "initial")
        add(
            "2",
            "chat/context_tx_committed",
            "1",
            changes=[{"operation": "derive"}, {"operation": "retire", "target": "0"}],
        )
        request("3", "retired")
        add(
            "4",
            "chat/context_tx_committed",
            "3",
            changes=[{"operation": "retire", "target": "missing"}],
        )
        request("5", "initial", "different")
        request("6", "retired")
        db.execute("PRAGMA query_only=ON")
        observed = history(db, "c", "1", "7", MODEL, "high", 262144)
        self.assertEqual(observed["all"]["requests"], 3)
        self.assertEqual(observed["groups"]["normal"]["targets_input"], 1)
        self.assertEqual(observed["groups"]["normal"]["targets_unknown"], 1)
        self.assertEqual(observed["groups"]["normal"]["one_pair"], 1)
        self.assertEqual(observed["same_reader_normal"]["longest"], 2)
        self.assertEqual(observed["same_reader_normal"]["followed_retired"], 1)

    def test_zero_interval_distinguishes_boundary_work(self):
        def event(n, business):
            return n, (
                "x",
                n,
                Space(220, 220, 200, 230),
                "owner",
                (n + 1, n + 2, 12),
                business,
                217,
                0,
                {},
            )

        stats = evaluate(
            {
                (i, "job"): [event(1, bool(i & 1)), event(3, bool(i & 2))]
                for i in range(4)
            }
        )
        self.assertEqual(
            stats["zero_step_boundary_work"],
            {"neither": 1, "opening": 1, "closing": 1, "both": 1},
        )

    def test_replayed_history_requires_correct_sources(self):
        record = {
            "changes": [
                {"operation": "derive", "detail": "batch2"},
                {"operation": "retire", "target": "batch1"},
            ]
        }
        assert_history(record, "batch2", "batch1")
        with self.assertRaises(ValueError):
            assert_history(record, "batch1", "batch1")
        with self.assertRaises(ValueError):
            assert_history(record, "batch3", "batch1")
        with self.assertRaises(ValueError):
            assert_history(record, "batch2", "batch0")

    def test_treatment_changes_only_protocol_operation(self):
        text = "The Runtime provides " + PREFIX + ORIGINAL + '"))'
        q = [
            {"role": "system", "content": ORIGINAL},
            {"role": "user", "content": [{"text": text}]},
            {"role": "user", "content": [{"text": ORIGINAL}]},
        ]
        proposed = project(q, True)
        self.assertEqual(proposed[0], q[0])
        self.assertEqual(proposed[-1], q[-1])
        self.assertEqual(
            proposed[1]["content"][0]["text"], text.replace(ORIGINAL, CANDIDATE)
        )
        self.assertEqual(project(q, False), q)
        with self.assertRaises(ValueError):
            project(proposed, True)
