import json
import sqlite3
import unittest

from .trace_costs import fixed_hits, pick
from .trace_overlap import blocks, outputs, reads, signature


def page(text, sha="a", path="file.py"):
    return f"[path={path}, bytes=100, sha256={sha*64}]\n[offset=0, shown_chars=20]\n{text}"


class ActionReviewTests(unittest.TestCase):
    def test_recheck_version_same_batch_and_empty_search(self):
        full = page("alpha\nbeta\ngamma")
        part = page("[lines=2..3, total-lines=3]\n   2 | beta\n   3 | gamma")
        rows = [(1, "read", "a", full), (1, "read", "b", part),
                (2, "read", "c", part), (3, "read", "d", page("alpha", sha="b")),
                (4, "read", "e", page("alpha", path="other.py")),
                (5, "read", "f", page("[query=x, matches=0]")),
                (6, "read", "g", full), (7, "read", "h", full), (7, "edit", "j", "ok")]
        result = reads(rows, {"a": 4, "b": 4, "c": 4})
        self.assertEqual(result["all_seen"], [2, 6])
        self.assertEqual(result["retired_only"], [6])
        self.assertEqual(result["counts"]["only_read"], 6)
        self.assertEqual(result["counts"]["empty"], 1)
        self.assertEqual(result["counts"]["retired_only_chars"], 14)

    def test_identical_range_with_active_copy_and_partial_return(self):
        rows = [(1, "read", "a", page("alpha")), (2, "read", "b", page("alpha")),
                (4, "read", "c", page("alpha")), (5, "read", "d", page("alphabeta"))]
        self.assertEqual(reads(rows, {"a": 3})["retired_only"], [])
        self.assertEqual(reads(rows, {"a": 3})["all_seen"], [2, 4])

    def test_overlapping_windows_count_union_and_keep_live_copy(self):
        text = "\n".join(str(i)*24 for i in range(7))
        series = [(1, text), (3, text), (4, text), (5, "abc\n"*5)]
        self.assertEqual(list(blocks(series, {1: 2})), [
            (1, 168, 0, 0), (3, 168, 168, 168), (4, 168, 168, 0), (5, 15, 0, 0)])

    def test_join_scope_uncommitted_maintenance_and_async_output(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("CREATE TABLE events(id, topic, payload);"
                         "CREATE INDEX idx_events_topic ON events(topic);")
        def emit(topic, **payload):
            db.execute("INSERT INTO events VALUES ('e',?,?)", (topic, json.dumps(payload)))
        receipts = [{"sha": c*64} for c in ("0", "f")]
        for i in (1, 0):
            req = signature({"digest": receipts[i]["sha"]})
            emit("runtime/model_usage", model_attempt_id=i+1, cache_wire={"request": req})
            emit("runtime/tool_calls_selected", model_attempt_id=i+1,
                 calls=[dict(id="same", name="context_tx")])
            emit("chat/tool_output", model_attempt_id=i+1, tool_call_id="same",
                 text="tool execution failed", tool_status="error")
        emit("chat/tool_output", tool_name="exec/background")
        result, retired = outputs(db, receipts)
        self.assertEqual([r[0] for r in result], [1, 2])
        self.assertFalse(retired)
        with self.assertRaises(ValueError):
            outputs(db, receipts + receipts[:1])

    def test_cache_runs_and_action_ordinals(self):
        rows = [dict(input=i+10, cached=h, output=1) for i,h in
                enumerate([0, 0, 0, 9, 9, 9, 7, 7, 7])]
        rows[-1]["input"] = 14
        runs = list(fixed_hits(rows, 3))
        self.assertEqual([(r["first"], r["last"], r["uncached"]) for r in runs], [(4, 6, 15)])
        self.assertEqual(pick(rows, [4, 5, 6])["weighted"], 31.35)
        for ids in ([0], [1, 1], [10]):
            with self.assertRaises(ValueError):
                pick(rows, ids)
