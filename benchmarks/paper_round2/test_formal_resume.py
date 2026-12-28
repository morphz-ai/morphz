import unittest

from .formal_resume import account, reconcile
from .background_results import intervals
from .round2_results import group


class PairedAccountingTests(unittest.TestCase):
    def test_partial_usage_and_missing_score_are_distinct(self):
        empty = account([])
        known = account([dict(input=40, cached=20, output=1)])
        partial = account([dict(input=3, cached=None, output=1)])
        def arm(score, usage=known):
            return dict(score=score, valid=score is not None, error=None,
                        all_usage=usage, usage=usage, probes=empty, ex_first=empty)
        stats = group({
            1: dict(morphz=arm(0), codex=arm(1)),
            2: dict(morphz=arm(None), codex=arm(0)),
            3: dict(morphz=arm(1, partial), codex=arm(1)),
            4: dict(morphz=arm(1)),
        })
        self.assertEqual(stats["statistics"]["passed"], [1, 2])
        self.assertEqual(stats["statistics"]["pairs"], 2)
        self.assertEqual(stats["complete_usage_pairs"], 1)
        self.assertEqual(stats["pair_cost"]["morphz"]["weighted"], 26)
        self.assertEqual(stats["pair_cost"]["codex"]["weighted"], 26)
        self.assertIsNone(stats["all_ended"]["morphz"]["weighted"])
        self.assertEqual(stats["all_ended"]["morphz"]["known"]["weighted"], 78)
        self.assertEqual(stats["all_ended"]["morphz"]["requests"], 4)
        self.assertEqual(stats["all_ended"]["morphz"]["unknown"], 1)

    def test_pending_overlap_and_last_item_are_distinct(self):
        jobs = [dict(ordinal=1, completion=3), dict(ordinal=2, completion=4),
                dict(ordinal=4, completion=4), dict(ordinal=5, completion=None)]
        shapes = [dict(digest=i, previous_count=i, retained=n, full_previous=i == n)
                  for i, n in enumerate((None, 1, 1, 0, 4, 4))]
        records = [dict(digest=i, input=i+5, cached=4 if 1 <= i <= 3 else 0, output=1)
                   for i in range(len(shapes))]
        t = intervals(jobs, shapes, records)
        self.assertEqual(t["during"], [2, 3, 4])
        self.assertEqual(t["during_changed"], [3, 4])
        self.assertEqual(t["last_only"], [3, 6])
        self.assertEqual(t["unknown"], 1)
        self.assertEqual(t["retained"], 2)
        self.assertEqual([(r["first"], r["last"]) for r in t["plateaus"]], [(2, 4)])
        with self.assertRaises(AssertionError):
            intervals(jobs, shapes, records[::-1])


class FormalResumeTests(unittest.TestCase):
    plan=dict(model="gpt-6.3-astra",effort="high",probe_fingerprint="probe")

    def fixture(self):
        receipts,wire,shapes=[],[],[]
        for i,digest in enumerate(("partial","probe","ok")):
            probe=i==1
            effort=None if probe else "high"
            req=dict(request=i,digest=digest,requested=self.plan["model"],health_probe=probe,
                     requested_effort=effort)
            values=dict(input=5,cached=2,output=1,reasoning=0) if i else dict(
                input=None,cached=None,output=None,reasoning=None)
            wire.extend([dict(req,phase="start"),dict(req,phase="end",model=req["requested"],
                        http=200,effort=effort,**values)])
            receipts.append(dict(sha=digest,status=200,health_probe=probe,model=req["requested"],
                                 tool_count=0 if probe else 11,effort=effort,**values))
            if not probe:
                shapes.append(dict(digest=digest,expected_profile=True,tool_count=11))
        return receipts,wire,shapes

    def test_unknown_usage_and_health_have_independent_ledgers(self):
        receipts,wire,shapes=self.fixture()
        receipts.append(dict(sha="rejected",health_probe=False,status=429,input=None,output=None))
        work,control,rejected=reconcile(receipts,wire,shapes,self.plan,"morphz")
        self.assertEqual(rejected,[429])
        self.assertIsNone(account(work)["weighted"])
        self.assertEqual(account(work)["requests"],2)
        self.assertEqual(account(work)["unknown"],1)
        self.assertEqual(account(work)["known"]["weighted"],8.1)
        self.assertEqual(account(control)["weighted"],8.1)

    def test_ordinary_work_does_not_inherit_probe_exception(self):
        for changes in (dict(effort=None),dict(health_probe=True),dict(sha="probe")):
            receipts,wire,shapes=self.fixture()
            receipts[2].update(changes)
            with self.assertRaises(AssertionError):
                reconcile(receipts,wire,shapes,self.plan,"morphz")
        args=self.fixture()
        for plan,arm in ((dict(self.plan,probe_fingerprint="other"),"morphz"),(self.plan,"codex")):
            with self.assertRaises(AssertionError):
                reconcile(*args,plan,arm)

    def test_missing_or_disagreeing_receipts(self):
        receipts,wire,shapes=self.fixture()
        for invalid in (wire[1:],wire+wire[:1]):
            with self.assertRaises(AssertionError):
                reconcile(receipts,invalid,shapes,self.plan,"morphz")
        receipts[-1].update(output=0)
        work,_,_=reconcile(receipts,wire,shapes,self.plan,"morphz")
        self.assertFalse(work[-1]["matched"])


class RoundTwoRollupTests(unittest.TestCase):
    def arm(self, score, unknown=False, error=None):
        result = account([dict(input=None if unknown else 100, cached=60, output=4)])
        return dict(valid=score is not None, score=score, error=error, usage=result,
                    probes=account([]), ex_first=account([]), all_usage=result)

    def test_only_complete_same_task_receipts_in_cost_comparison(self):
        from .round2_results import group
        r = group({1: dict(morphz=self.arm(1), codex=self.arm(0)),
                   2: dict(morphz=self.arm(0, True), codex=self.arm(1)),
                   3: dict(morphz=self.arm(None, error="VerifierTimeoutError"), codex=self.arm(1)),
                   4: dict(codex=self.arm(1))})
        self.assertEqual(r["finished_pairs"], 3)
        self.assertEqual(r["statistics"]["pairs"], 2)
        self.assertEqual(r["statistics"]["passed"], [1, 1])
        self.assertEqual(r["statistics"]["only"], [1, 1])
        self.assertEqual(r["complete_usage_pairs"], 1)
        self.assertEqual(r["pair_cost"]["morphz"]["weighted"], 63)
        self.assertEqual(r["all_ended"]["codex"]["weighted"], 252)
        self.assertEqual(r["all_ended"]["morphz"]["known"]["weighted"], 126)
        self.assertIsNone(r["all_ended"]["morphz"]["weighted"])
        self.assertEqual(r["both_pass"]["morphz"]["requests"], 0)

    def test_trace_count_is_independent_of_runner_status(self):
        from .round2_results import per_score
        arm = dict(self.arm(0), tests=dict(passed=1, tests=1), traces=dict(passed_traces=28, total_traces=29))
        self.assertEqual(per_score(arm), "0（轨迹 28/29）")
        self.assertEqual(per_score(self.arm(None)), "缺分")
        self.assertEqual(per_score(None), "待归档")

    def test_media_inversion_and_interrupted_stream(self):
        import json
        import sqlite3
        from .media_order import order_evidence
        from .usage_events import signature
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("CREATE TABLE events(topic TEXT, payload TEXT); "
                         "CREATE INDEX idx_events_topic ON events(topic);")
        def event(topic, attempt, **data):
            payload = json.dumps(dict(model_attempt_id=attempt, **data))
            db.execute("INSERT INTO events VALUES (?,?)", (topic, payload))
        receipts = []
        for i in range(18):
            digest = f"{i:02x}" * 32
            receipts.append(dict(sha=digest))
            event("runtime/model_usage", i, cache_wire={"request":signature({"digest":digest})})
            event("chat/assistant_call", i, tool_calls=[dict(id=str(j)) for j in range(3)])
            for j in ([2,1,0] if i == 16 else [0,1,2]):
                event("chat/tool_output", i, tool_call_id=str(j),
                      model_attachments=[dict(media_type="image/png" if j!=1 else "text/plain")])
            event("runtime/model_attempt_state", i, state="finished", model_input_attachment_count=2,
                  model_input_total_bytes=100, context_shadow={"view":dict(new_seed=i==0)})
        event("runtime/model_attempt_state", 18, state="streaming", model_input_attachment_count=2)
        rows = order_evidence(db, receipts)
        self.assertEqual(len(rows), 19)
        self.assertEqual([r["ordinal"] for r in rows if r["inverted"]], [17])
        self.assertEqual(rows[16]["images"], 2)
        self.assertEqual(rows[16]["image_returns"], 2)
        self.assertFalse(rows[-1]["settled"])
        self.assertIsNone(rows[-1]["new_seed"])
        with self.assertRaises(ValueError):
            order_evidence(db, receipts + [receipts[0]])

    def test_recalls_separate_overlap_retirement_and_exact_identity(self):
        import json
        import sqlite3
        from .formal_patterns import recalled
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.execute("CREATE TABLE events(id, topic)")
        db.execute("INSERT INTO events VALUES ('a', 'chat/tool_output')")
        key = dict(event_id="@e1", topic="chat/tool_output", document_id="a")
        direct = json.dumps(dict(key, offset=0, text="PRIVATE"))
        page = dict(preview_offset=1, preview="RIV", offset=2, end_offset=3)
        search = json.dumps(dict(key, context_delivery="event-search", returned=1, matches=[page]))
        records = [(1, "read", "a", "PRIVATE"), (3, "recall", "b", direct),
                   (4, "recall", "c", search), (6, "recall", "d", search)]
        rows = recalled(db,records,{"a":5})
        self.assertEqual([r["retired_before"] for r in rows], [False, False, True])
        self.assertEqual([r["fully_covered_by_prior_recall"] for r in rows], [False, True, True])
        self.assertEqual([r.get("repeat_match_positions") for r in rows], [None, 0, 1])
        self.assertTrue(all(r["verified"] for r in rows))
        self.assertNotIn("PRIVATE", json.dumps(rows))

    def test_decisions_have_no_job_but_unknown_tools_require_receipts(self):
        import json
        import sqlite3
        from .formal_patterns import background
        from .usage_events import signature
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("CREATE TABLE events(topic TEXT, timestamp TEXT, payload TEXT);"
                         "CREATE INDEX idx_events_topic ON events(topic);")
        def emit(topic, **data):
            db.execute("INSERT INTO events VALUES (?, '1970-01-01T00:00:03Z', ?)", (topic,json.dumps(data)))
        rows = [dict(sha="00"*32, t=2),dict(sha="01"*32, t=4)]
        for i,r in enumerate(rows,1):
            emit("runtime/model_usage", model_attempt_id=i, cache_wire=dict(request=signature(dict(digest=r["sha"]))))
        emit("chat/assistant_call", model_attempt_id=1, tool_calls=[dict(id=1,function=dict(name="exec"))])
        emit("runtime/tool_calls_selected", model_attempt_id=1, calls=[dict(id=1,name="exec")])
        emit("chat/tool_output", model_attempt_id=1, tool_call_id=1,
             text=json.dumps(dict(task_status="running", completion_pending=True, task_id="private")))
        emit("chat/tool_output", task_id="private")
        emit("chat/assistant_call", model_attempt_id=2, tool_calls=[dict(id=4,function=dict(name="no_reply"))])
        info = background(db,rows)
        self.assertEqual(info["jobs"],[dict(ordinal=1, completion=1)])
        self.assertEqual(info["controls"],[dict(ordinal=2, decision="no_reply")])
        self.assertEqual(info["pending"]+info["unlinked"]+info["missing"],0)
        self.assertNotIn("private",json.dumps(info))
        emit("chat/assistant_call", model_attempt_id=2, tool_calls=[dict(id=5,function=dict(name="exec"))])
        with self.assertRaises(AssertionError):
            background(db,rows)
