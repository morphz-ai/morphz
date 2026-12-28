import copy
import json
import sqlite3
from hashlib import sha256
import unittest

from .append_reasoning import audit
from .append_results import align_concurrent, compare_items, correlate, public_rows, usage_for
from .usage_events import signature


def fixture():
    messages, wire, events = [], [], []
    # Interleaved A1 B1 A2 B2 A3. Last item of A2 gets replaced in A3.
    for i, (thread, ids) in enumerate([(1, "ab"), (2, "a"), (1, "abc"), (2, "ae"), (1, "abd")]):
        digest = sha256(str(i).encode()).hexdigest()
        items = [[sha256(s.encode()).hexdigest(), 1, None, None] for s in ids]
        messages.append(dict(started=i, digest=digest, items=items))
        tokens = dict(input=100+i, cached=i, output=10, reasoning=4)
        call = dict(phase="start", ordinal=42+i, started=i, digest=digest, elapsed=1.2, **tokens)
        wire.append(call)
        events.append(dict(signature=signature(call), thread=thread, root=thread, session=1,
                           identity_ok=True, route_ok=True, trigger="other", kind="execution", seed=None,
                           delta=None, window=262144, waits=int(i==0), delegates=int(i==0), **tokens))
    return messages, wire, dict(rows=list(reversed(events)), unmatched_waits=0,
                                unmatched_delegates=0, delivery=None)


class AppendTests(unittest.TestCase):
    def test_interleaved_threads_and_wait(self):
        summary, rows = correlate(*fixture())
        self.assertEqual((summary["first"], summary["full"], summary["comparisons"]), (2, 2, 3))
        self.assertEqual((summary["resumed"], summary["resumed_full"]), (1, 1))
        self.assertEqual(rows[2]["previous"], 1)
        self.assertEqual(rows[3]["previous"], 2)
        self.assertEqual((rows[4]["retained"], rows[4]["full"]), (2, False))
        self.assertEqual(summary["changed"], [5])

    def test_entire_vector_matters(self):
        self.assertEqual(compare_items([1, 2], [1]), (1, False))
        self.assertEqual(compare_items([1, 2], [1, 2]), (2, True))
        self.assertEqual(compare_items([1, 2], [2, 1, 3]), (0, False))
        self.assertEqual(compare_items([], [3]), (0, False))

    def test_duplicate_and_missing_never_guessed(self):
        msgs, calls, exp = fixture()
        exp["rows"].pop()
        exp["rows"].append(copy.deepcopy(exp["rows"][0]))
        summary, rows = correlate(msgs, calls, exp)
        self.assertEqual(summary["association"]["issues"], 2)
        self.assertEqual((rows[0]["issue"], rows[-1]["issue"]), ("missing", "ambiguous"))
        self.assertNotIn("thread", rows[-1])

    def test_wrong_usage_or_window_is_rejected(self):
        for key in ("cached", "window", "reasoning"):
            msgs, calls, exp = fixture()
            exp["rows"][0][key] += 1
            with self.assertRaises(AssertionError):
                correlate(msgs, calls, exp)

    def test_same_thread_overlap_flag(self):
        msgs, calls, exp = fixture()
        calls[0]["elapsed"] = 2.1
        summary, rows = correlate(msgs, calls, exp)
        self.assertTrue(rows[2]["overlapping_same_thread"])
        self.assertEqual(summary["association"]["overlaps"], 1)

    def test_skip_task_first_not_each_thread_and_do_not_double_count_reasoning(self):
        msgs, calls, exp = fixture()
        trial = (None, None, calls, [])
        usage = usage_for([trial, trial], True)
        self.assertEqual(usage["requests"], 8)
        self.assertEqual(usage["weighted"], 8*(100+5*10)+20*.05)
        calls[-1]["input"] = None
        self.assertIsNone(usage_for([trial], True)["weighted"])

    def test_public_codes_reproduce_wire_comparison(self):
        msgs, calls, exp = fixture()
        p, rows = correlate(msgs, calls, exp)
        public = list(public_rows("fixed", 41, (None, p, calls, rows), msgs))
        for row in public:
            if "previous" in row:
                base = public[row["previous"]-1]
                self.assertEqual(compare_items(base["items"], row["items"]),
                                 (row["retained"], row["full"]))

    def test_codex_stream_is_not_called_a_runtime_thread(self):
        msgs, calls, _ = fixture()
        p, rows = correlate(msgs, calls)
        self.assertEqual(p["first"], 1)
        self.assertNotIn("threads", p)
        self.assertTrue(all("thread" not in r for r in rows))

    def test_concurrent_receipts_match_only_by_unique_digest(self):
        _, calls, exp = fixture()
        original = [{"sha":r["digest"]} for r in calls]
        swapped = [original[i] for i in (1,0,2,3,4)]
        ordered, mapping = align_concurrent(swapped, calls, exp)
        self.assertEqual(ordered, original)
        self.assertEqual(swapped[0], original[1])
        self.assertEqual(mapping, [dict(outbound=1, relay=2), dict(outbound=2, relay=1)])
        with self.assertRaises(ValueError):
            align_concurrent([original[i] for i in (2,1,0,3,4)], calls, exp)
        with self.assertRaises(ValueError):
            align_concurrent(swapped[1:], calls, exp)

    def test_reasoning_audit_counts_without_exporting_content(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("create table events(topic text, payload text);"
                         "create index idx_events_topic on events(topic)")
        item = dict(type="reasoning", encrypted_content="placeholder", id="test-only")
        usage = dict(model_attempt_id="private-attempt", cache_wire={"request":"signature"})
        call = dict(model_attempt_id="private-attempt", tool_calls=[{}, {}],
                    provider_continuation={"reasoning_items":[item]})
        db.executemany("insert into events values(?,?)",
                       [("runtime/model_usage", json.dumps(usage)), ("chat/assistant_call", json.dumps(call))])
        row = audit(db)["signature"]
        self.assertEqual((row["tool_calls"], row["encrypted_count"]), (2, 1))
        expected = sha256(json.dumps(item, separators=(",", ":")).encode()).hexdigest()
        self.assertEqual(row["items"][0]["sha256"], expected)
        for value in ("private-attempt", "placeholder", "test-only"):
            self.assertNotIn(value, json.dumps(row))
