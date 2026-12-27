import hashlib
import io
import json
import unittest
from .diagnostic_meter import TOOLS, Observer
from .diagnostic_export import exec_blocks, file_reads


class SingleArmDiagnosticTests(unittest.TestCase):
    def setUp(self):
        self.buf = io.StringIO()
        self.observer = Observer(self.buf)
        self.q = {"input":[{"role":"user","content":"PRIVATE_BODY"}],
                  "instructions":"PRIVATE_INSTRUCTIONS", "prompt_cache_key":"PRIVATE_ROUTE",
                  "tools":[{"name":k,"description":"PRIVATE_DESCRIPTION"} for k in sorted(TOOLS)]}

    def observe(self, trial="d-11-morphz"):
        raw = json.dumps(self.q)
        entry = dict(started=10, trial=trial, requested="gpt-6.3-astra", requested_effort="high",
                     digest=hashlib.sha256(raw.encode()).hexdigest())
        ok = self.observer.record(self.q, {"session_id":"PRIVATE_ID","Authorization":"PRIVATE_CREDENTIAL"},entry)
        self.assertEqual(raw,json.dumps(self.q))
        self.assertNotIn("PRIVATE",self.buf.getvalue())
        return ok

    def test_full_prefix_and_first_difference(self):
        self.assertTrue(self.observe())
        self.q["input"].append({"type":"function_call_output","output":"PRIVATE_OUTPUT"})
        self.assertTrue(self.observe())
        self.q["input"][1]["output"] = "PRIVATE_CHANGED"
        self.assertTrue(self.observe())
        self.q["input"].pop()
        self.assertTrue(self.observe())
        self.assertTrue(self.observe("d-18-morphz"))
        first,more,changed,shorter,new = map(json.loads,self.buf.getvalue().splitlines())
        self.assertIsNone(first["retained"])
        self.assertEqual(more["retained"], 1)
        self.assertTrue(more["full_previous"])
        self.assertEqual(changed["first_changed_index"], 1)
        self.assertFalse(shorter["full_previous"])
        self.assertIsNone(shorter["first_changed_index"])
        self.assertIsNone(new["previous_count"])

    def test_reject_wrong_trial_and_unexpected_first_profile(self):
        self.assertFalse(self.observe("p1-11-morphz"))
        self.assertFalse(self.observe("d-11-codex"))
        self.q["tools"][0]["name"]="PRIVATE_UNKNOWN_TOOL"
        self.assertFalse(self.observe())
        self.assertFalse(self.observe())
        self.assertEqual(len(self.observer.previous),0)

    def test_sibling_outputs_and_unparsed_input(self):
        text = "\n".join(str(i)*24 for i in range(5))
        rows = [(1,"exec","a",text),(1,"exec","b",text),(3,"exec","c",text)]
        out = exec_blocks(rows,{"a":2})
        self.assertEqual((out["seen"],out["retired_only"]), (120,0))
        out = exec_blocks(rows,{"a":2,"b":2})
        self.assertEqual(out["retired_only"], 120)
        unknown = file_reads([(1,"read","x","unknown")],{})
        self.assertEqual(unknown["unknown_pages"], [1])
        self.assertEqual(unknown["all_seen"], [])


class PrefixEvidenceTests(unittest.TestCase):
    def test_bounds_cover_all_possible_common_lengths(self):
        from .diagnostic_prefix import bounds
        def sample(n, step, same):
            marks = []
            for i in range(0, n, step):
                end = min(i+step,n)
                marks.append(str(end) + ("same" if end <= same else "different"))
            return dict(items=n, stride=step, prefixes=marks)
        for a,b in ((0,1),(1,0),(4,8),(7,14),(9,9),(10,9),(15,14),(127,129),(131,261)):
            for common in range(min(a,b)+1):
                for left,right in ((1,1),(1,2),(2,4),(4,2),(4,4)):
                    lo,hi = bounds(sample(a,left,a),sample(b,right,common))
                    self.assertLessEqual(lo,common)
                    self.assertLessEqual(common,hi)
                    if left == right == 1:
                        self.assertEqual((lo,hi),(common,common))
        self.assertEqual(bounds(None,sample(1,1,1)),(None,None))
        with self.assertRaises(AssertionError):
            bounds(dict(items=3,stride=2,prefixes=[]),sample(1,1,1))

    def test_identical_prefix_across_plateau_not_just_pairwise(self):
        from .diagnostic_compare import common_items
        a,b,c,d = (["a",3],["b",5],["c",7],["d",1])
        parts = [dict(items=s) for s in ([a,b,c],[a,b,d],[a,d],[a,b,c])]
        self.assertEqual(common_items(parts), dict(items=1,bytes=3))
        self.assertEqual(common_items(parts[:2]), dict(items=2,bytes=8))
        self.assertEqual(common_items(parts+[dict(items=[])]), dict(items=0,bytes=0))

    def test_drop_first_per_task_preserves_missed_input(self):
        from .diagnostic_compare import series
        out = series([dict(input=i,cached=4,output=1) for i in range(7,12)])
        self.assertEqual(out["ex_first"],
                         dict(count=4,input=38,cached=16,uncached=22,output=4,weighted=42.8))
        self.assertEqual((out["fixed"][0]["first"],out["fixed"][0]["last"]), (1,5))
        self.assertEqual(series([dict(input=10,cached=0,output=0)])["ex_first"]["count"],0)

    def test_attribution_and_cohort_switch_are_not_inferred_from_token_granularity(self):
        from .diagnostic_compare import cache_transitions
        rows = [dict(input=a, cached=b) for a,b in
                [(131,0),(203,128),(252,128),(270,0),(281,249),(300,256),(315,256)]]
        meta = [dict(attribution=a,full_previous=f,cohort=k) for a,f,k in
                [(True,None,1),(False,True,1),(False,False,1),(True,False,2),
                 (False,False,1),(True,None,1),(False,None,1)]]
        out = cache_transitions(rows,meta)
        self.assertEqual(out["absent_full"]["prior_input_minus_three"],1)
        self.assertEqual(out["absent_changed"]["same_hits"],1)
        self.assertEqual(out["absent_changed"]["earlier_cohort_return"],1)
        self.assertEqual(out["absent_unknown"]["same_hits"],1)
        self.assertEqual(out["attributed_unknown"]["count"],1)
        self.assertEqual(sum(v["count"] for v in out.values()),len(rows)-1)

    def test_maintenance_free_text_is_not_released(self):
        from .diagnostic_maintenance import receipt
        row = receipt(4, dict(reason="Superseded PRIVATE_FILE under pressure",
                        transaction_id="PRIVATE_ID", status="committed",
                        changes=[dict(operation="retire", target="PRIVATE_TOKEN")]))
        self.assertNotIn("PRIVATE", json.dumps(row))
        self.assertEqual(set(row["reason_terms"]), {"pressure","superseded"})
        self.assertEqual(row["operations"], {"retire":1})
        self.assertIsNone(receipt(4,{})["reason"])

    def test_recall_identity_requires_same_source_and_returned_range(self):
        import sqlite3
        from contextlib import closing
        from .diagnostic_revisits import revisits
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("CREATE TABLE events (id,topic)")
            db.execute("INSERT INTO events VALUES ('a','chat/tool_output')")
            item = dict(topic="chat/tool_output", event_id="@e1", text="PRIVATE", offset=2,total_chars=10)
            calls = [(1,"other","a","//PRIVATE!"),(3,"recall","b",json.dumps(item)),
                     (4,"recall","c",json.dumps(dict(item,offset=0))),
                     (5,"recall","d",json.dumps(dict(item,event_id="@e2")))]
            rows = revisits(db,calls,{"a":2})["recall"]
        self.assertEqual([r["verified"] for r in rows],[True,False,False])
        self.assertEqual((rows[0]["source"],rows[0]["retired_at"],rows[0]["ordinal"]),(1,2,3))
        self.assertNotIn("PRIVATE",json.dumps(rows))


class DiagnosticReceiptTests(unittest.TestCase):
    def test_verify_with_two_ledgers_rejects_wrong_body_and_task(self):
        from pathlib import Path
        import tempfile
        from .diagnostic_result import verify
        from .reconcile_live import save
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            tag, model = "d-11-morphz", "model"
            save(root/"plan.json", dict(commit="pinned",model=model,effort="high"))
            item = dict(task="case",task_checksum="abc",instruction_sha256="prompt")
            save(root/"terminal-pause.json",dict(tasks={"11":item}))
            metrics = dict(input=20,cached=5,output=10,reasoning=2)
            receipt = dict(sha="hash",model=model,effort="high",status=200,tool_count=11,
                           tool_input=3,**metrics)
            data = dict(trial_name=tag,task_checksum="abc",sha256={"agent/instruction.md":"prompt"},
                        setup_rc=0,version="pinned",receipts=[receipt],reward=0,reward_valid=True,
                        error=None,agent_rc=0,tests={},subscores=[],
                        tokens=dict(n_input_tokens=20,n_cache_tokens=5,n_output_tokens=10))
            save(root/"evidence-11.json",data)
            info = dict(trial=tag,digest="hash",request="test",started=10)
            wire = [dict(phase="start",**info),dict(phase="end",http=200,model=model,effort="high",
                                                     **info,**metrics)]
            save(root/"wire.jsonl",wire,jsonl=True)
            save(root/"messages.jsonl",[dict(**info,expected_profile=True,tool_count=11,known_tools=[],
                    previous_count=None,retained=None,full_previous=None,first_changed_index=None)],jsonl=True)
            result = verify(root,root,11)
            self.assertEqual(result["attempts"],1)
            self.assertEqual(result["full"]["weighted"],65.25)
            self.assertFalse(result["events_verified"])
            wire[1]["digest"] = "changed"
            save(root/"wire.jsonl",wire,jsonl=True)
            with self.assertRaises(AssertionError):
                verify(root,root,11)
            wire[1]["digest"] = "hash"
            save(root/"wire.jsonl",wire,jsonl=True)
            data["task_checksum"]="wrong"
            save(root/"evidence-11.json",data)
            with self.assertRaises(AssertionError):
                verify(root,root,11)


class DiagnosticWorkTests(unittest.TestCase):
    def test_distinguish_pending_command_probe_and_completed_suite(self):
        from .diagnostic_work import execution
        pending = execution(json.dumps({"command":"python - <<'PY'\nassert True\nPY"}),
                            dict(task_status="running",completion_pending=True))
        self.assertTrue(pending["pending"])
        self.assertIn("assertion",pending["flags"])
        self.assertNotIn("suite",pending["flags"])
        done = execution(json.dumps({"command":"python -m unittest tests"}),
                         dict(output="Ran 4 tests in 0.12s\nOK",exit_code=0))
        self.assertFalse(done["pending"])
        self.assertEqual((done["suite_size"],done["suite_status"]),(4,"ok"))

    def test_only_confirmed_mutations_count_as_file_receipts(self):
        from .diagnostic_work import receipts
        sha = "a"*64
        edit = f"File edit succeeded: path=a b replacements=1 bytes=20 sha256={sha}\n..."
        self.assertEqual(receipts("edit",edit),[("a b",sha,"edit")])
        write = f"File write succeeded: operation=overwrite path=a b bytes=40 sha256={sha}\n..."
        self.assertEqual(receipts("write",write),[("a b",sha,"overwrite")])
        patch = dict(dry_run=True,files=[dict(path="a b",op="update",sha256=sha)])
        self.assertEqual(receipts("edit",json.dumps(patch)),[])
        patch["dry_run"]=False
        self.assertEqual(receipts("edit",json.dumps(patch)),[("a b",sha,"update")])

    def test_read_before_write_and_test_are_separate_requests(self):
        from .diagnostic_work_result import summarize
        steps = [[dict(tool="read")],
                 [dict(tool="edit", ok=True,conflict=False,args_truncated=True,
                       files=[dict(op="edit",test=False)],expected=[])],
                 [dict(tool="exec",flags=["suite"],pending=False,args_truncated=False,
                       suite_size=2,suite_status="failed",exit_code=1)]]
        rows = [dict(ordinal=i,selected=[t["tool"] for t in s],input=4,cached=2,output=1)
                for i,s in enumerate(steps,1)]
        out=summarize(rows,dict(requests=[dict(ordinal=i,calls=s) for i,s in enumerate(steps,1)],
                                pending=0,unmatched_completions=0))
        self.assertEqual(out["groups"]["direct_test"]["ordinals"],[2])
        self.assertEqual(out["cas"]["args_truncated"],1)
        self.assertNotIn("expected_visible",out["cas"])
        self.assertEqual(out["suites"][0]["status"],"failed")

    def test_dependency_is_boolean_and_skip_is_an_observation(self):
        from .diagnostic_work import barrier
        self.assertEqual(barrier('{"after_edits":true}',""),(True,None))
        self.assertEqual(barrier('{"after_edits":false}',""),(False,None))
        self.assertEqual(barrier('{}',""),("absent",None))
        self.assertEqual(barrier('{"after_edits":"true"}',"exec.after_edits must be a boolean"),
                         ("invalid","invalid_flag"))
        self.assertEqual(barrier('{"after_edits":true}',"An edit was a dry run. No check ran against the preview."),
                         (True,"preview"))


class ContinuationPresenceTests(unittest.TestCase):
    def test_pages_count_assistant_turns_not_reasoning_items(self):
        import sqlite3
        from contextlib import closing
        from .diagnostic_continuation import assistant_counts
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("CREATE TABLE events(topic TEXT, payload TEXT);"
                             "CREATE INDEX idx_events_topic ON events(topic);")
            for i in range(35):
                row = {"tool_calls":[{}] if i != 0 else []}
                if i%2==0:
                    item = {"encrypted_content":"PRIVATE_TEST" if i==34 else ""}
                    row["provider_continuation"] = dict(protocol="openai-responses",reasoning_items=[item,item])
                db.execute("INSERT INTO events VALUES (?,?)",("chat/assistant_call",json.dumps(row)))
            result = assistant_counts(db)
        self.assertEqual(result,dict(tool_responses=34,provider_continuation=17,
                                    responses_reasoning_items=17,with_nonempty_encrypted_content=1))

    def test_adjacent_excludes_first_and_other_trials(self):
        from pathlib import Path
        import tempfile
        from .diagnostic_continuation import wire_counts
        rows = [dict(trial="d-18-morphz",items=[["",0,"function_call"]]),
                dict(trial="d-11-morphz",items=[["",0,"function_call"]]),
                dict(trial="d-18-morphz",items=[["",0,"reasoning"],["",0,"reasoning"]]),
                dict(trial="d-18-morphz",items=[],route={"previous_response_id":["",1]})]
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/"test.jsonl"
            path.write_text("".join(json.dumps(r)+"\n" for r in rows))
            counts=wire_counts(path)
        self.assertEqual(counts,dict(adjacent=2,reasoning=1,function_call=0,function_call_output=0,
                                     previous_response_id_present=1))


class NativeWireAuditTests(unittest.TestCase):
    def sample(self,arm):
        encrypted = int(arm=="C")
        common = dict(arm=arm,complete=True,returned_encrypted=1,returned_calls=1)
        a = dict(common,mode="first",source_items=1,items=1,added_calls=0,added_encrypted=0,carried_encrypted=0)
        b = dict(common,mode="native",source_items=2,items=3+encrypted,added_calls=1,
                 added_encrypted=encrypted,carried_encrypted=encrypted)
        records = [dict(ordinal=1,digest="a",outbound_digest="a",native18=a),
                   dict(ordinal=2,digest="b",outbound_digest="c",native18=b)]
        source = [dict(ordinal=1,digest="a",items=1),dict(ordinal=2,digest="b",items=2)]
        shape = dict(expected_profile=True,trial="d-18-morphz",route={"prompt_cache_key":["a"]},tools=["t"])
        items = [["",0,None]]
        sent = items+[["",0,"reasoning"]]*encrypted+[["",0,"function_call"],["",0,"function_call_output"]]
        shapes = [dict(shape,digest="a",items=items,full_previous=None),
                  dict(shape,digest="c",items=sent,full_previous=True)]
        return records,shapes,source

    def test_original_and_physical_request_digests_are_separate(self):
        from .diagnostic_native_result import transport
        for arm in ("B","C"):
            rows,shapes,source=self.sample(arm)
            result = transport(rows,shapes,source,arm)
            self.assertEqual(result["counts"]["added_encrypted"],int(arm=="C"))
            self.assertEqual(result["full_sent_prefix"],1)
            shapes[1]["digest"]="b"
            with self.assertRaises(AssertionError):
                transport(rows,shapes,source,arm)

    def test_omit_in_c_or_include_in_b_fails(self):
        from .diagnostic_native_result import transport
        for arm in ("B","C"):
            rows,shapes,source=self.sample(arm)
            rows[1]["native18"]["added_encrypted"]=int(arm=="B")
            with self.assertRaises(AssertionError):
                transport(rows,shapes,source,arm)

    def test_observer_disagrees_with_native_counter(self):
        from .diagnostic_native_result import transport
        for arm,index in (("B",-1),("C",1),("C",0)):
            rows,shapes,source=self.sample(arm)
            shapes[1]["items"][index]=["changed",0,None]
            with self.assertRaises(AssertionError):
                transport(rows,shapes,source,arm)

    def test_fallback_does_not_count_as_continuation(self):
        from .diagnostic_native_result import transport
        rows,shapes,source=self.sample("C")
        rows[1]["native18"].update(mode="prefix",added_calls=0,added_encrypted=0,
                                    carried_encrypted=0,items=2)
        rows[1]["outbound_digest"]="b"
        shapes[1].update(digest="b",items=[["new",0,None]]*2,full_previous=False)
        result=transport(rows,shapes,source,"C")
        self.assertEqual(result["fallback"],[(2,"prefix")])
        self.assertEqual(result["counts"]["added_encrypted"],0)
        self.assertEqual(result["counts"]["encrypted_at_fallback"],1)
        self.assertEqual(result["counts"]["encrypted_at_end"],1)

    def test_runtime_changes_and_transport_fallback_have_distinct_prefix_sizes(self):
        from .diagnostic_native_summary import changed_prefixes
        rows = [dict(selected=["read"]*2,input=500),
                dict(ordinal=2,input=540,cached=100,view=dict(delta_reason="reuse"))]
        obs = [{},dict(full_previous=False,previous_count=15,retained=2)]
        source = [dict(items=8),dict(ordinal=2,lower=6,upper=7)]
        point, = changed_prefixes(rows,obs,source)
        self.assertEqual(point["runtime_before"],8)
        self.assertEqual(point["runtime_retained_range"],[6,7])
        self.assertEqual((point["sent_before"],point["sent_retained"]),(15,2))
        self.assertEqual(point["prior_tools"],{"read":2})

    def test_early_read_count_excludes_unknown_and_later_requests(self):
        from .diagnostic_native_summary import early_steps
        rows = [dict(input=810,cached=500,output=20)]*3
        groups = {k:dict(ordinals=[]) for k in ("inspect","source","test_files","suite")}
        groups["read_only"]=dict(ordinals=[1,2,3])
        work = dict(groups=groups,suites=[])
        reads = dict(all_seen=[2,3],unknown_pages=[1])
        early = early_steps(rows,work,reads,2)
        self.assertEqual(early["all_seen"],[2])
        self.assertEqual(early["usage"]["input"],1620)
        self.assertEqual(early["unknown_pages"],1)
        reads["unknown_pages"]=[2]
        with self.assertRaises(AssertionError):
            early_steps(rows,work,reads,2)

    def test_interruption_keeps_paid_attempts_and_rejects_missing_end(self):
        from .diagnostic_native_summary import split_cut
        wire = [dict(phase=p,request=1,runtime_digest="x") for p in ("start","end")]
        good = dict(sha="x",status=200,usage=True,response=True)
        blocked = [dict(sha="y",status=s,usage=False,response=False) for s in (429,400,400,400)]
        attempts = [good]+blocked
        self.assertEqual(split_cut(attempts,wire)[2:],([good],blocked))
        with self.assertRaises(AssertionError):
            split_cut(attempts,wire[:1])
        with self.assertRaises(AssertionError):
            split_cut(attempts,wire[:1]+[dict(wire[1],request=2)])
        for change in (dict(usage=True),dict(response=True),dict(sha="x")):
            with self.assertRaises(AssertionError):
                split_cut(attempts[:-1]+[dict(blocked[-1],**change)],wire)
