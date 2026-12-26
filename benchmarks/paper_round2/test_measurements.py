"""Fabricated receipts only. Never read user profiles or request content."""
import io
import json
import unittest

from .measurements import export, project, reconcile_requests


def row(request="r1", **changes):
    evidence = dict(batch="b", experiment="ME-09", case_id="c", arm="native",
                    phase="maintenance", status="complete", request_id=request)
    record = dict(
        event_id="e1", attempt_id="a1", session_id="s1", thread_id="t1",
        model_binding=dict(route_id="route", endpoint="SECRET", auth_account_id="SECRET"),
        context_shadow={"view": dict(new_seed=True, delta_reason="budget",
                        maintenance_assignment="owner", maintenance_space=dict(
                            total=100, mind=50, protected=15, inbox=40, partial=True))},
        usage=dict(input_tokens=101, cached_input_tokens=0, cache_write_input_tokens=1,
                   uncached_input_tokens=100, output_tokens=20, reasoning_tokens=5,
                   raw=["SECRET"]),
        charge={"amount": 42}, cost={"amount": 42}, prompt="SECRET")
    return project(record, evidence | changes)


class TestMeasurements(unittest.TestCase):
    def test_cache_write_is_part_of_miss_and_reasoning_is_part_of_output(self):
        r = row()
        self.assertEqual((r["miss"], r["ordinary_input"], r["write"]), (101, 100, 1))
        self.assertEqual((r["output"], r["reasoning"]), (20, 5))
        self.assertTrue(r["maintenance_space"]["partial"])
        self.assertEqual(r["delta_reason"], "budget")
        self.assertIn("maintenance_receipt_id", r["unknown"])
        self.assertIn("rebuild_reason", r["unknown"])
        self.assertNotIn("cached", r["unknown"])
        self.assertNotIn("SECRET", json.dumps(r))

    def test_attempt_id_is_not_provider_identity(self):
        report = reconcile_requests([row(None)], basis="actual")
        self.assertEqual(report["unidentified_rows"], 1)
        self.assertFalse(report["all_identified_and_priced"])
        self.assertEqual(report["unique_identified_requests"], 0)

    def test_failure_with_no_usage_is_visible(self):
        data = dict(record=None, evidence=dict(batch="b", experiment="ME-06", arm="m",
                    case_id="c", phase="retry", status="failed", http_status=503))
        output = io.StringIO()
        export(io.BytesIO(json.dumps(data).encode()), output)
        r = json.loads(output.getvalue())
        self.assertEqual(r["http_status"], 503)
        for k in ("input", "cached", "output", "miss", "maintenance_space", "actual_micros"):
            self.assertIsNone(r[k])

    def test_cost_sources_are_distinct(self):
        r = row(simulated_micros=12, price_version="p1", currency="CNY")
        a = reconcile_requests([r], basis="actual")
        self.assertFalse(a["all_identified_and_priced"])
        self.assertTrue(reconcile_requests([r], basis="simulated")["all_identified_and_priced"])
        with self.assertRaises(ValueError):
            row(actual_micros=0, currency="CNY")

    def test_zero_hit_and_new_retry_count(self):
        r = row()
        summary = reconcile_requests([r, r, row("r2", parent_request_id="r1")], basis="actual")
        self.assertEqual(summary["identified_only"]["observed"]["input"], 202)
        self.assertEqual(summary["identified_only"]["cache_rate"], 0)
        with self.assertRaises(ValueError):
            reconcile_requests([r, row(delivered=1)], basis="actual")

    def test_anomalies_rejected(self):
        with self.assertRaises(ValueError):
            row(route="other")
        with self.assertRaises(ValueError):
            row(delivered=2, planned=1)
        with self.assertRaises(ValueError):
            row(cold_start="False")
        with self.assertRaises(ValueError):
            reconcile_requests([row(), row("r2", batch="different")], basis="actual")
        with self.assertRaises(ValueError):
            reconcile_requests([row(currency="USD"), row("r2", currency="CNY")], basis="actual")
