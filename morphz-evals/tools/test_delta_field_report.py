import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from delta_field_report import PAGE, QUERY, Usage, measure


class FieldReportTest(unittest.TestCase):
    def test_real_window_includes_cold_start_retry_and_last_partial_page(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "sample #1.sqlite"
            db = sqlite3.connect(path)
            db.execute("create table events(topic text, payload text)")
            db.execute("create index idx_events_topic on events(topic)")
            plan = db.execute("EXPLAIN QUERY PLAN " + QUERY, (0, PAGE, PAGE)).fetchall()
            self.assertIn("rowid>?", str(plan))
            self.assertNotIn("TEMP B-TREE", str(plan))
            for seq, model, total, hit in [
                (1, "outside", 999, 999),
                (2, "one", 100, 0),
                (PAGE + 1, "one", 900, 810),
                (PAGE + 2, "two", 1000, 890),
                (PAGE + 3, "outside", 1, 0),
            ]:
                usage = dict(input_tokens=total, cached_input_tokens=hit, output_tokens=5)
                payload = dict(attempt_id=f"call-{seq}", model_binding={"physical_model": model},
                               usage=usage)
                db.execute("insert into events(rowid,topic,payload) values(?,?,?)",
                           (seq, "runtime/model_usage", json.dumps(payload)))
            db.execute("insert into events(rowid,topic,payload) values(3,'chat/reply','ignored')")
            db.commit()
            db.close()
            data = measure(path, 1, PAGE + 2)
            self.assertEqual(set(data["models"]), {"one", "two"})
            self.assertEqual(data["models"]["one"]["hit_rate"], .81)
            self.assertEqual(data["overall"]["hit_rate"], .85)
            self.assertEqual(data["overall"]["zero_hits"], 1)
            self.assertEqual(data["overall"]["uncached"], 300)
            self.assertEqual(data["overall"]["output"], 15)
            self.assertEqual(data["reference_cost"]["unit"], "input-token-equivalent")
            self.assertEqual(data["overall"]["equivalent_input_tokens"], 530)
            self.assertIsNone(data["overall"]["reasoning"])
            self.assertIsNone(measure(path, PAGE + 3)["overall"]["equivalent_input_tokens"])
            self.assertIsNone(measure(path, PAGE + 3)["overall"]["hit_rate"])
            with self.assertRaises(ValueError):
                measure(path, 0, PAGE + 4)

    def test_match_starts_retries_and_missing_usage_across_pages(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "events.sqlite"
            db = sqlite3.connect(path)
            db.execute("create table events(topic text, payload text)")

            def write(seq, attempt, state, cached=None):
                view = dict(delta=attempt != "b", new_seed=attempt == "a", retry=attempt == "b")
                payload = dict(attempt_id=attempt, model="test", context_shadow=dict(view=view))
                topic = "runtime/model_attempt_state"
                if state == "usage":
                    topic = "runtime/model_usage"
                    payload["usage"] = dict(input_tokens=100, output_tokens=1, cached_input_tokens=cached)
                else:
                    payload["state"] = state
                db.execute("insert into events(rowid,topic,payload) values(?,?,?)",
                           (seq, topic, json.dumps(payload)))

            write(1, "never sent", "queued")
            write(2, "a", "streaming")
            write(PAGE + 1, "a", "usage", 0)
            write(PAGE + 2, "a", "usage", 0)
            write(PAGE + 3, "a", "failed")
            write(PAGE + 4, "b", "streaming")
            write(PAGE + 5, "b", "usage", 80)
            write(PAGE + 6, "c", "streaming")
            write(PAGE + 7, "c", "interrupted")
            write(PAGE + 8, "c", "usage", 100)
            write(PAGE + 9, "b", "usage", 79)
            db.commit()
            db.close()

            partial = measure(path, 0, PAGE + 7)
            self.assertIsNone(partial["overall"]["hit_rate"])
            self.assertIsNone(partial["overall"]["equivalent_input_tokens"])
            self.assertEqual(partial["metered_only"]["equivalent_input_tokens"], 136)
            self.assertEqual(partial["retries"]["equivalent_input_tokens"], 32)
            self.assertEqual(measure(path, 0, PAGE + 8)["overall"]["equivalent_input_tokens"], 150)
            self.assertEqual(partial["overall"]["requests"], 3)
            self.assertEqual(partial["metered_only"]["hit_rate"], .4)
            self.assertEqual(partial["coverage"]["starts_without_usage"], 1)
            self.assertEqual(partial["coverage"]["duplicate_usage"], 1)
            self.assertEqual(partial["coverage"]["usage_without_charge"], 2)
            self.assertEqual(partial["layouts"]["new_seed"]["zero_hits"], 1)
            self.assertEqual(partial["layouts"]["full"]["uncached"], 20)
            self.assertEqual(partial["retries"]["requests"], 1)
            self.assertEqual(measure(path, 0, PAGE + 8)["overall"]["hit_rate"], .6)
            tail = measure(path, PAGE + 7, PAGE + 8)
            self.assertEqual(tail["coverage"]["usage_without_start"], 1)
            self.assertEqual(tail["overall"]["cached"], 100)
            with self.assertRaisesRegex(ValueError, "conflicting usage"):
                measure(path, 0)

    def test_reclaim_at_request_zero_has_its_own_bill_and_cannot_fill_the_lost_receipt(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "events.sqlite"
            db = sqlite3.connect(path)
            db.execute("create table events(topic text, payload text)")
            view = dict(new_seed=True, delta=True, retry=False)
            start = dict(activation_id="a", state="streaming", model="m",
                         context_shadow=dict(view=view))
            receipt = dict(model="m", usage=dict(input_tokens=100, output_tokens=3,
                                                 cached_input_tokens=0))

            def write(attempt, row):
                topic = "runtime/model_usage" if "usage" in row else "runtime/model_attempt_state"
                db.execute("insert into events values (?, ?)",
                           (topic, json.dumps(dict(row, attempt_id=attempt))))

            write("a", start)
            write("a_response_retry_claim_6_0", start)
            write("a_response_retry_claim_6_0", receipt)
            write("a_response_retry_1", dict(receipt, activation_id="a"))
            write("a_response_retry_claim_6_x", dict(receipt, activation_id="a"))
            write("other_response_retry_claim_6_0", dict(receipt, activation_id="a"))
            write("a", receipt)
            db.commit()
            db.close()
            gap = measure(path, 0, 3)
            self.assertEqual(gap["coverage"]["starts_without_usage"], 1)
            self.assertIsNone(gap["overall"]["equivalent_input_tokens"])
            self.assertEqual(gap["retries"]["equivalent_input_tokens"], 112)
            self.assertEqual(gap["layouts"]["new_seed"]["requests"], 2)
            self.assertEqual(gap["metered_only"]["zero_hits"], 1)
            complete = measure(path, 0)
            self.assertEqual(complete["retries"]["requests"], 2)
            self.assertEqual(complete["retries"]["equivalent_input_tokens"], 224)
            self.assertEqual(complete["overall"]["equivalent_input_tokens"], 560)

    def test_conflicting_identity_cannot_become_an_extra_hit(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "conflicting.sqlite"
            db = sqlite3.connect(path)
            db.execute("create table events(topic text, payload text)")
            start = dict(attempt_id="one", model="a", state="streaming")
            sample = dict(attempt_id="one", model="b",
                          usage=dict(input_tokens=100, cached_input_tokens=100, output_tokens=1))
            for payload in (start, {**start, "model": "b"}, sample, {**sample, "attempt_id": ""}):
                topic = "runtime/model_usage" if "usage" in payload else "runtime/model_attempt_state"
                db.execute("insert into events values (?, ?)", (topic, json.dumps(payload)))
            db.commit()
            db.close()
            with self.assertRaisesRegex(ValueError, "inconsistent attempt start"):
                measure(path, 0, 2)
            with self.assertRaisesRegex(ValueError, "invalid attempt ID"):
                measure(path, 3, 4)
            self.assertEqual(measure(path, 1, 3)["overall"]["hit_rate"], 1)

    def test_cost_includes_cache_writes_and_counts_reasoning_only_within_output(self):
        usage = Usage()
        usage.record(100, None, 30, 20, 10, 110, 7)
        report = usage.report()
        self.assertEqual(report["reasoning"], 7)
        self.assertEqual(report["equivalent_input_tokens"], 95)
        with self.assertRaisesRegex(ValueError, "reasoning exceeds output"):
            usage.record(100, 50, 50, 0, 10, 110, 11)
        usage.record(100, None, None, None, 10, 110)
        self.assertIsNone(usage.report()["equivalent_input_tokens"])

    def test_cost_matches_frozen_me08_including_unsuccessful_tasks(self):
        root = Path(__file__).resolve().parents[2] / "docs/research/paper_evaluation/artifacts"
        fixture = root / "me08_prefix_cache_ab_89adf73_all89_20260830"
        audit = json.loads((fixture / "CACHE_AUDIT.json").read_text())
        scores = json.loads((fixture / "all_89_cache_ab_summary.json").read_text())["per_task"]
        passed = {s["task"] for s in scores if s["control"] and s["structured_deltas"]}
        paired = {}
        for arm, expected in [("control", 53779840.6), ("structured-deltas", 21443523.6)]:
            total = Usage()
            paired[arm] = {}
            for row in audit[arm]["per_task"]:
                if not row["requests"]:
                    continue
                # Linear reference weights also apply to per-task token sums.
                counters = [row[k + "_tokens"] for k in (
                    "input", "cached_input", "uncached_input", "cache_write_input",
                    "output", "total", "reasoning",
                )]
                total.record(*counters)
                task = Usage()
                task.record(*counters)
                paired[arm][row["task"]] = task.report()
            self.assertEqual(total.report()["equivalent_input_tokens"], expected)
        self.assertEqual(len(passed), 66)
        more_expensive = set()
        for name in passed:
            a, b = paired["control"][name], paired["structured-deltas"][name]
            if (b["hit_rate"] > a["hit_rate"]
                    and b["equivalent_input_tokens"] > a["equivalent_input_tokens"]):
                more_expensive.add(name)
        self.assertEqual(len(more_expensive), 6)
        self.assertIn("extract-elf", more_expensive)

    def test_attribution_distinguishes_writes_and_missing_reports(self):
        usage = Usage()
        usage.record(100, None, 30, 20, 10, 110)
        self.assertEqual(usage.cached, 50)
        usage.record(100, None, None, None, 10, 110)
        self.assertIsNone(usage.report()["hit_rate"])
        self.assertEqual(usage.report()["incomplete"], 1)
        for row in [(100, 101, None, 0, 1, None), (100, 50, 49, 0, 2, 102),
                    (100, 50, None, 0, 2, 103), (100, -1, None, 0, 5, None)]:
            with self.assertRaises(ValueError):
                Usage().record(*row)


if __name__ == "__main__":
    unittest.main()
