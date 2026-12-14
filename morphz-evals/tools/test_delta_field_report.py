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
            plan = db.execute("EXPLAIN QUERY PLAN " + QUERY, (0, PAGE, PAGE)).fetchall()
            self.assertIn("rowid>?", str(plan))
            for seq, model, total, hit in [
                (1, "outside", 999, 999),
                (2, "one", 100, 0),
                (PAGE + 1, "one", 900, 810),
                (PAGE + 2, "two", 1000, 890),
                (PAGE + 3, "outside", 1, 0),
            ]:
                usage = dict(input_tokens=total, cached_input_tokens=hit, output_tokens=5)
                payload = dict(model_binding={"physical_model": model}, usage=usage)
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
            self.assertIsNone(measure(path, PAGE + 3)["overall"]["hit_rate"])
            with self.assertRaises(ValueError):
                measure(path, 0, PAGE + 4)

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
