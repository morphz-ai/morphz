"""Recover ME-06 arm-level evidence without rerunning the live model, including all raw scores."""
from collections import Counter,defaultdict
from pathlib import Path
import hashlib
import os
import sys

from benchmarks.paper_round2.reconcile_live import read,lines,match,save,total,fingerprint

FROZEN="b613e38c2a366233dda5a47799e9e2d91f0c15db"
BIN="ae482b2d8b5a9348e75a1fd7ea760c13a0b8a3eaf986b0ce2a4556c43a7ea128"


def key(r):
    return (r["input"],r["cached"],r["output"],r["reasoning"])


def replay(m):
    assert fingerprint(m/"morphz")==BIN
    [suite]=list((m/"real06-2").glob("ME-06-real-p1-*"))
    assert read(suite/"semantic_rescore_report.json")["score_count"]==6
    ledger=[x for x in lines(m/"me06-realpilot-v2-wire.jsonl") if x["phase"]=="end"]
    todo=match(ledger)
    cases=[]
    joins=[]
    grouped=defaultdict(list)
    for folder in sorted(suite.glob("me06-p1-*"),key=lambda f:f.name[-2:]):
        order=["controlled_compaction","full_morphz"]
        if folder.name.endswith("02"):
            order.reverse()
        for arm in order:
            a=folder/arm
            r=read(a/"arm_report.json")
            assert all(r[k] for k in ("immutable_artifacts_complete","model_binding_valid","passed_gate"))
            sc=read(a/"score.json")
            assert sc==read(a/"semantic_rescore.json")==r["score"]
            assert sc["visible_hash_matches"] and sc["protocol_shape_valid"]
            n=r["business_calls"]+r["maintenance_calls"]
            batch=ledger[len(joins):len(joins)+n]
            if arm=="full_morphz":
                raw=[x["payload"] for x in read(a/"events.json") if x["topic"]=="runtime/model_usage"]
                w=[todo.pop(x["cache_wire"]["request"]) for x in raw]
                assert {x["id"]for x in w}=={x["id"]for x in batch}
            else:
                calls=sorted(a.glob("model_call_stage_*.json"),key=lambda p:(p.name[:19],"business" in p.name))
                raw=[read(p)for p in calls]
                w=batch
                for x in batch:
                    assert todo.pop(next(k for k,v in todo.items() if v["id"]==x["id"]))==x
            assert n==len(w)==len(raw)
            for event,rec in zip(raw,w):
                u=event["usage"]
                expected=tuple(u[x+"_tokens"]for x in ("input","cached_input","output","reasoning"))
                assert key(rec)==expected,(folder.name,arm,expected,key(rec))
                view=(event.get("context_shadow") or {}).get("view")or {}
                joins.append(dict(arm=arm,fixture=folder.name,request=rec["request"],ordinal=rec["ordinal"],
                    provider_id=rec["id"],method="request_digest" if arm=="full_morphz" else "serial_order_usage_crosscheck",
                    thread=event.get("thread_id"),session=event.get("session_id"),
                    reason=view.get("delta_reason"),space=view.get("maintenance_space"),
                    stage=event.get("stage"),kind=event.get("kind")))
            grouped[arm].extend(batch)
            cases.append(dict(fixture=folder.name,arm=arm,checkpoints=len(r["checkpoints"]),
                business=r["business_calls"],maintenance_or_extra=r["maintenance_calls"],
                fields=sc["state_fields_correct"],fields_total=sc["state_fields_total"],
                success=sc["semantic_success"],isolation=sc["context_isolation_success"],
                unique=sc["unique_final_action_success"],score_sha256=fingerprint(a/"score.json"),
                raw_sha256=fingerprint(a/"observed_episode.json"),usage=total(batch)))
    assert not todo and len(cases)==6
    return dict(commit=FROZEN,binary=BIN,
        suite_finalization="git rev-parse HEAD failed in isolated fixture directory after six arm reports",
        rescore_sha256=fingerprint(suite/"semantic_rescore_report.json"),cells=cases,
        arms={k:total(v) for k,v in grouped.items()}),joins


if __name__=="__main__":
    os.umask(0o077)
    m=Path(sys.argv[1])
    result,joins=replay(m)
    save(m/"analysis/control.requests.jsonl",joins,jsonl=True)
    save(m/"analysis/control.json",result)
    print([(k,v["requests"],v["weighted"]) for k,v in result["arms"].items()])
