"""Separate original runtime snapshots from native-wire receipts. No access to message text."""
from collections import Counter
from pathlib import Path
import sys
from .diagnostic_compare import inspect
from .reconcile_live import lines,read,save
from .usage_events import signature


def transport(records,shapes,source,arm):
    assert arm in ("B","C") and len(records) == len(shapes) == len(source) > 1
    modes = Counter()
    totals = Counter()
    prev = None
    prev_items = []
    for i,(r,s,t) in enumerate(zip(records,shapes,source),1):
        a = r["native18"]
        assert r["ordinal"] == t["ordinal"] == i
        assert r["digest"] == t["digest"] and r["outbound_digest"] == s["digest"]
        assert s["expected_profile"] and s["trial"] == "d-18-morphz"
        assert "previous_response_id" not in s["route"]
        assert a["arm"] == arm and a["source_items"] == t["items"] and a["items"] == len(s["items"])
        mode = a["mode"]
        assert mode in {"first","scope","incomplete","prefix","boundary","native","unpaired"}
        modes[mode] += 1
        if prev is None:
            assert mode=="first"
        if mode == "native":
            # Verify the suffix actually observed on the outgoing request independently
            # of the adapter's own counters. Only digests, lengths and item types survive.
            assert prev["complete"] and s["items"][:len(prev_items)] == prev_items
            suffix = Counter(v[2] for v in s["items"][len(prev_items):])
            assert suffix["function_call"] == suffix["function_call_output"] == a["added_calls"]
            assert suffix["reasoning"] >= a["added_encrypted"]
            assert a["added_calls"] > 0 and a["added_calls"] == prev["returned_calls"]
            assert r["digest"] != r["outbound_digest"]
            assert a["added_encrypted"] == (prev["returned_encrypted"] if arm=="C" else 0)
            assert a["carried_encrypted"] == prev["carried_encrypted"] + a["added_encrypted"]
            assert s["full_previous"]
            totals["native_with_new_encrypted"] += int(a["added_encrypted"]>0)
        else:
            assert r["digest"] == r["outbound_digest"]
            assert a["added_calls"] == a["added_encrypted"] == a["carried_encrypted"] == 0
            assert not any(v[2] in {"reasoning","function_call","function_call_output"} for v in s["items"])
            if prev:
                totals["encrypted_at_fallback"] += prev.get("returned_encrypted",0)
        if arm=="B":
            assert a["carried_encrypted"] == 0
            assert all(v[2] != "reasoning" for v in s["items"])
        for k in ("added_calls","added_encrypted","returned_calls","returned_encrypted"):
            totals[k] += a.get(k,0)
        totals["complete_stream"] += int(a["complete"])
        totals["sent_with_encrypted"] += int(a["carried_encrypted"]>0)
        totals["sent_with_native_call"] += int(any(v[2]=="function_call" for v in s["items"]))
        totals["sent_with_native_result"] += int(any(v[2]=="function_call_output" for v in s["items"]))
        totals["sent_with_reasoning"] += int(any(v[2]=="reasoning" for v in s["items"]))
        prev,prev_items = a,s["items"]
    assert modes["first"] == 1
    totals["encrypted_at_end"] = prev.get("returned_encrypted",0)
    if arm == "C":
        assert totals["returned_encrypted"] == (totals["added_encrypted"]
                + totals["encrypted_at_fallback"] + totals["encrypted_at_end"])
    return dict(arm=arm,modes=dict(modes),counts=dict(totals),
                fallback=[(r["ordinal"],r["native18"]["mode"]) for r in records[1:]
                          if r["native18"]["mode"]!="native"],
                full_sent_prefix=sum(s["full_previous"] is True for s in shapes),
                route_variants=len({s["route"]["prompt_cache_key"][0] for s in shapes}),
                tool_variants=len({s["tools"][0] for s in shapes}))


def check(root,base):
    plan = read(root/"plan.json")
    orig = read(base/"plan.json")
    assert all(plan[k]==orig[k] for k in ("commit","tree","source","window","model","effort","jobs"))
    live = read(root/"result-18.json")
    assert live["events_verified"] and not live["missing_usage"]
    assert live["profile_match_count"]==live["attempts"] and live["reward_valid"]
    data = read(root/"evidence-18.json")
    prior = read(base/"evidence-18.json")
    assert prior["task_checksum"] == data["task_checksum"]
    assert prior["sha256"]["agent/instruction.md"]==data["sha256"]["agent/instruction.md"]
    assert prior["version"] == data["version"]
    assert (root/"bin.sha256").read_bytes()==(base/"bin.sha256").read_bytes()
    assert (root/"inputs.sha256").read_bytes()==(base/"inputs.sha256").read_bytes()
    records = [dict(r,key=signature(r)) for r in lines(root/"joined-18.jsonl")]
    shapes = list(lines(root/"messages.jsonl"))
    source = read(root/"new-prefix-18.json")
    assert len(records)==live["attempts"]
    assert all(s["tools"][0]==read(base/"diagnostic-13bb.lock.json")["first_request_tools_sha256"]
               for s in shapes)
    evidence = inspect(records, data["events"], source, read(root/"new-maintenance-18.json"),
                       read(root/"new-revisits-18.json"))
    checks = read(root/"ctrf-18.json")
    assert checks["sha"]==data["sha256"]["verifier/ctrf.json"]
    assert checks["names"]==read(base/"ctrf-18.json")["names"]
    return dict(transport=transport(records,shapes,source,plan["arm"]),
                runtime=evidence, result=live)


if __name__ == "__main__":
    root,base = map(Path,sys.argv[1:3])
    out = check(root,base)
    save(root/"native-check.json",out)
    print(out["transport"])
