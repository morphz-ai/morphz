"""Read-only analysis of the unadapted b293 release. Keep historical controls separate."""
from collections import Counter, defaultdict
from pathlib import Path
import sys

from .diagnostic_compare import inspect
from .diagnostic_native_summary import behavior, changed_prefixes
from .diagnostic_result import totals
from .diagnostic_work_result import summarize
from .reconcile_live import fingerprint, lines, read, save
from .trace_costs import usage
from .usage_events import signature


def observed(rows, shapes):
    assert len(rows)==len(shapes)>0
    counts = Counter()
    prior = []
    no_new_pairs = []
    added_reasoning = []
    for i,(r,s) in enumerate(zip(rows,shapes),1):
        assert r["ordinal"]==i and r["digest"]==s["digest"] and "outbound_digest" not in r
        assert s["expected_profile"] and s["tool_count"]==11
        assert s["model"]=="gpt-6.3-astra" and s["effort"]=="high"
        assert "previous_response_id" not in s["route"]
        items = s["items"]
        types = Counter(v[2] for v in items)
        if i==1:
            assert s["full_previous"] is None
        else:
            assert s["previous_count"]==len(prior)
            assert s["full_previous"]==(items[:len(prior)]==prior)
            # Compare multiplicities over the whole previous request. A changed
            # prefix alone must not turn every retained pair into a fresh one.
            fresh = Counter(map(tuple,items))-Counter(map(tuple,prior))
            delta = Counter()
            for item,n in fresh.items():
                delta[item[2]]+=n
            pair_count = min(delta["function_call"],delta["function_call_output"])
            counts["added_pair_candidates"]+=pair_count
            counts["new_pair_requests"]+=int(pair_count>0)
            if not pair_count:
                no_new_pairs.append(i)
            if delta["reasoning"]:
                added_reasoning.append(i)
        assert 0<=s["native_encrypted"]<=types["reasoning"]
        counts["with_encrypted"]+=int(s["native_encrypted"]>0)
        counts["with_reasoning"]+=int(types["reasoning"]>0)
        counts["with_call"]+=int(types["function_call"]>0)
        counts["with_result"]+=int(types["function_call_output"]>0)
        counts["with_both"]+=int(types["function_call"]>0 and types["function_call_output"]>0)
        counts["count_imbalance"]+=int(types["function_call"]!=types["function_call_output"])
        counts["retained_all"]+=int(s["full_previous"] is True)
        prior=items
    return dict(counts,requests=len(rows),adjacent=len(rows)-1,
                no_new_pairs=no_new_pairs,added_reasoning=added_reasoning,
                new_reasoning_requests=len(added_reasoning),
                tools_variants=len({s["tools"][0] for s in shapes}),
                cache_key_variants=len({s["route"]["prompt_cache_key"][0] for s in shapes}))


def command_summary(commands,steps):
    by_request = defaultdict(list)
    for command in commands:
        by_request[command["ordinal"]].append(command)
    last_write = 0
    last_run = {}
    ids = {name:set() for name in ("suite","repeat_suite","repeat_suite_since_write",
                                    "repeat_exec","process_or_tail","wait_reference","status_reference")}
    for step in steps:
        i,calls = step["ordinal"],step["calls"]
        if any(c["tool"] in ("edit","write") and c["ok"] and not c["dry_run"] for c in calls):
            last_write=i
        selected=by_request[i]
        for c in selected:
            for tag in c["flags"]:
                if tag in ids:
                    ids[tag].add(i)
            earlier = last_run.get(c["group"])
            if earlier is not None and earlier<i:
                ids["repeat_exec"].add(i)
                if "suite" in c["flags"]:
                    ids["repeat_suite"].add(i)
                    if earlier>last_write:
                        ids["repeat_suite_since_write"].add(i)
        for c in selected:
            if c["group"] is not None:
                last_run[c["group"]]=i
    return {k:sorted(v) for k,v in ids.items()}


def intervals(ends):
    """Observed gaps between requests include tool execution and any idle time."""
    elapsed = sum(r["elapsed"] for r in ends)
    span = ends[-1]["started"]+ends[-1]["elapsed"]-ends[0]["started"]
    gaps = [(i,b["started"]-a["started"]-a["elapsed"])
            for i,(a,b) in enumerate(zip(ends,ends[1:]),1)]
    assert all(t>=-0.01 for _,t in gaps)
    assert abs(sum(t for _,t in gaps)+elapsed-span)<0.01
    return dict(span_s=round(span,2),response_s=round(elapsed,2),between_s=round(span-elapsed,2),
                gaps_60s=[dict(after=i,seconds=round(t,2)) for i,t in gaps if t>=60])


def interrupt_boundary(attempts,wire):
    """Keep the partial HTTP 200 and rejected probes separate from the measured prefix."""
    starts = [r for r in wire if r["phase"]=="start"]
    ends = {r["request"]:r for r in wire if r["phase"]=="end"}
    assert len(wire)==len(starts)*2 and len(starts)==len(ends)>1
    assert set(ends)=={s["request"] for s in starts}
    forwarded = attempts[:len(starts)]
    probes = attempts[len(starts):]
    assert len(forwarded)==len(starts)
    assert all(t["usage"] and t["response"] for t in forwarded[:-1])
    assert not forwarded[-1]["usage"] and not forwarded[-1]["response"]
    for i,(t,s) in enumerate(zip(forwarded,starts)):
        w=ends[s["request"]]
        assert t["sha"]==s["digest"]==w["digest"] and t["status"]==w["http"]==200
        assert t["model_match"] and t["high"] and t["tool_count"]==11
        assert not {"runtime_digest","native18"}.intersection(s.keys() | w.keys())
        assert w["model"]==s["requested"]=="gpt-6.3-astra"
        assert w["effort"]==s["requested_effort"]=="high"
        assert w["status"]==("completed" if i<len(starts)-1 else "in_progress")
        for key in ("input","cached","output","reasoning"):
            assert t[key]==w.get(key)
            if i==len(starts)-1:
                assert t[key] is None
            elif key!="reasoning":
                assert isinstance(t[key],int) and t[key]>=0
        if i<len(starts)-1:
            assert t["cached"]<=t["input"]
    assert not {t["sha"] for t in probes}.intersection(s["digest"] for s in starts)
    assert all(t["status"]==400 and not t["usage"] and not t["response"] and
               t["no_effort"] and t["tool_count"]==0 for t in probes)
    return [ends[s["request"]] for s in starts],probes


def interrupted(root):
    tag="r293-13-morphz"
    assert not (root/"result-13.json").exists()
    obs=[s for s in lines(root/"messages.jsonl") if s["trial"]==tag]
    wire=[s for s in lines(root/"wire.jsonl") if s["trial"]==tag]
    capture=read(root/"interrupted-evidence-13.json")
    lock=read(root/"diagnostic-b293.lock.json")
    case=next(c for c in lock["cases"] if c["rank"]==13)
    assert case["instruction"]==capture["files"]["agent/instruction.md"]
    sent,probes=interrupt_boundary(capture["attempts"],wire)
    events=capture["events"]
    assert len(obs)==len(sent)==len(events["requests"])+1==48
    assert len(probes)==capture["local_probe_rejections"]==6
    assert all(o["tools"][0]==lock["first_request_tools_sha256"] for o in obs)
    rows=[]
    for i,w in enumerate(sent,1):
        row=dict(ordinal=i,digest=w["digest"],key=signature(w),started=w["started"],
                 **{k:w.get(k) for k in ("input","cached","output","reasoning")})
        if i<len(sent):
            event=events["requests"][i-1]
            assert event["digest"]==row["digest"] and event["ordinal"]==i
            assert all(row[k]==event["usage"][v] for k,v in (("input","input_tokens"),
                       ("cached","cached_input_tokens"),("output","output_tokens")))
            row.update(selected=[c["name"] for c in event["selected"]],view=event["view"])
        rows.append(row)
    native=observed(rows,obs)
    measured=rows[:-1]
    evidence=inspect(measured,events,capture["prefix"],capture["transactions"],capture["revisits"],obs[:-1])
    work=summarize(measured,capture["work"])
    assert len(capture["commands"])==evidence["selected"].get("exec",0)
    out=dict(rank=13,state="infrastructure-interruption",score=None,checks=None,verifier_run=False,
             forwarded=len(sent),metered=len(measured),unknown_usage=[len(sent)],in_flight=0,
             local_probe_rejections=len(probes),last_state=capture["last_state"],
             known_usage=totals(measured),known_ex_first=totals(measured[1:]),first=totals(measured[:1]),
             native_all_sent=native,provider=capture["continuation"],retirements=evidence["retirements"],
             timing=intervals(sent),
             rebuilds=evidence["rebuilds"],tools=evidence["selected"],delta=evidence["delta"],
             behavior=behavior(work,events),commands=command_summary(capture["commands"],capture["work"]["requests"]),
             background=work["jobs"],snapshot=capture["manifest"],receipts=capture["sha"])
    save(root/"interrupted-joined-13.jsonl",rows,jsonl=True)
    save(root/"interrupted-13.json",out)
    return out


def analyze(root,n):
    result = read(root/f"result-{n}.json")
    rows = list(lines(root/f"joined-{n}.jsonl"))
    shapes = [s for s in lines(root/"messages.jsonl") if s["trial"]==result["trial"]]
    counts = observed(rows,shapes)
    ends = [r for r in lines(root/"wire.jsonl") if r["trial"]==result["trial"] and r["phase"]=="end"]
    assert [r["digest"] for r in ends]==[r["digest"] for r in rows]
    assert all(r["status"]=="completed" and r["http"]==200 for r in ends)
    assert counts["retained_all"]==result["retained_all"]
    detail = read(root/f"actions-{n}.json")
    work = summarize(rows,detail["work"])
    commands = detail["commands"]
    steps = detail["work"]["requests"]
    assert Counter(c["ordinal"] for c in commands)==Counter(
        r["ordinal"] for r in steps for c in r["calls"] if c["tool"]=="exec")
    cmd = command_summary(commands,steps)
    comparison = read(root/"comparison.json")[str(n)]
    evidence = comparison["diagnostic"]["evidence"]
    changes = changed_prefixes(rows,shapes,read(root/f"new-prefix-{n}.json"))
    checks = comparison["diagnostic"]["checks"]
    assert len(rows)==result["attempts"] and result["events_verified"]
    assert totals(rows)==result["full"] and totals(rows[1:])==result["ex_first"]
    assert len(rows)==counts["retained_all"]+len(changes)+1
    assert len(result["subscores"])==checks[1] and result["subscores"].count("passed")==checks[0]
    return dict(rank=n,score=result["reward"],checks=checks,subscores=result["subscores"],
                full=result["full"],ex_first=result["ex_first"],first=result["first"],
                timing=intervals(ends),first_tool_input=rows[0]["tool_input"],
                tools=evidence["selected"],native=counts,provider=detail["continuation"],
                transitions=changes,maintenance=evidence["maintenance"],delta=evidence["delta"],
                retirements=evidence["retirements"],rebuilds=evidence["rebuilds"],
                fixed=result["fixed"],behavior=behavior(work,result),commands=cmd,
                background=work["jobs"],suites=work["suites"],historical_codex=comparison["historical_codex"])


def aggregate(samples):
    """Require one verified attempt per case. Interruption cost belongs to a separate ledger."""
    ranks = [s["rank"] for s in samples]
    assert len(set(ranks))==len(ranks)>0
    assert all(s["score"] in (0,1) and s["checks"][1]>0 for s in samples)
    out = dict(ranks=ranks,passed=sum(int(s["score"]) for s in samples),
               checks=[sum(s["checks"][i] for s in samples) for i in (0,1)])
    for key in ("full","ex_first"):
        entries = [s[key] for s in samples]
        combined = usage(entries)
        combined["count"] = sum(u["count"] for u in entries)
        assert combined["uncached"]==sum(u["uncached"] for u in entries)
        assert abs(combined["weighted"]-sum(u["weighted"] for u in entries))<0.001
        out[key]=combined
    assert out["full"]["count"]-out["ex_first"]["count"]==len(ranks)
    return out


def release(root):
    """Summarize both frozen batches without publishing request IDs or tool arguments."""
    resume=root/"recovery"
    retry=resume/"s13"
    a,b,c=(read(p/"diagnostic-b293.lock.json") for p in (root,resume,retry))
    assert a["ranks"]==[11,18,13,17] and b["ranks"]==[17,13]
    assert a["commit"]=="b293de2176c2eef68254dbe439aee8ef8bf1037a"
    assert a["transport"]=="unmodified" and not a["prewarm"]
    assert a["bin"]["bin/morphz"]=="1bc76108e026f2e7a31b6dfea978710e747d68f07336f5ec8759fb5b5b3bb93a"
    same=("commit","tree","source","build_scope","build_paths","bin","historical_fixture_sha256",
          "paired_lock","model","effort","window","historical_morphz","historical_codex",
          "live_arms","prewarm","transport","permissions","first_request_observed_tools",
          "first_request_tools_sha256")
    assert c["ranks"]==[13] and all(a[k]==b[k]==c[k] for k in same)
    assert a["local"]["round2_meter.py"]==b["local"]["round2_meter.py"]
    groups=[]
    for p,lock,ranks in ((root,a,[11,18,13]),(resume,b,[17]),(retry,c,[13])):
        tags=[lock["labels"]+"-"+str(n)+"-morphz" for n in ranks]
        wire=list(lines(p/"wire.jsonl"))
        assert list(dict.fromkeys(r["trial"] for r in wire))==tags
        assert all(r["tools"][0]==a["first_request_tools_sha256"] for r in lines(p/"messages.jsonl"))
        files=("messages.jsonl","wire.jsonl","plan.json","comparison.json","diagnostic-b293.lock.json",
               "resources.jsonl")
        groups.append(dict(order=ranks,variant=lock["variant"],local=lock["local"],observer=lock["observer"],
                           diagnostic=lock["diagnostic"],artifacts={f:fingerprint(p/f) for f in files}))
    cut=interrupted(root)
    results=[]
    controls={"historical_codex":[],"historical_morphz":[]}
    for n in a["ranks"]:
        p,lock=(root,a) if n in (11,18) else (resume,b) if n==17 else (retry,c)
        case=next(c for c in lock["cases"] if c["rank"]==n)
        original=next(c for c in a["cases"] if c["rank"]==n)
        assert all(case[k]==original[k] for k in ("task_checksum","instruction","task_package",
                                                  "agent_limit_s","verifier_limit_s"))
        assert case["status"]=="verified"
        v=analyze(p,n)
        assert read(p/f"verified-{n}.json")==v
        e=read(p/f"evidence-{n}.json")
        assert case["receipts_sha256"]==e["sha256"]["receipts"]
        assert e["sha256"]["verifier/ctrf.json"]==read(p/f"ctrf-{n}.json")["sha"]
        assert e["reward_valid"] and not e["error"] and e["agent_rc"]==0
        base=read(p/"comparison.json")[str(n)]
        for key,samples in controls.items():
            hist=base[key]
            assert hist["historical"]
            samples.append(dict(rank=n,score=hist["reward"],**{k:hist[k] for k in
                ("checks","subscores","full","first","ex_first","sha")}))
        del v["historical_codex"]
        native=v["native"]
        for key in ("added_reasoning","no_new_pairs"):
            del native[key]
        v["commands"]={k:len(x) for k,x in v["commands"].items()}
        v["prefix_changed"]=[t["request"] for t in v["transitions"]]
        v["changed_usage"]=usage([
            r for r in lines(p/f"joined-{n}.jsonl") if r["ordinal"] in v["prefix_changed"]])
        del v["transitions"]
        files=[f"{k}-{n}.json" for k in ("actions","evidence","verified","new-maintenance","new-revisits")]
        results.append(dict(v,case=case,artifacts={f:fingerprint(p/f) for f in files}))
    partial=read(root/"interrupted-evidence-13.json")
    cut["config_sha256"]=partial["files"]["agent/r2.toml"]
    cut["evidence_sha256"]=fingerprint(root/"interrupted-evidence-13.json")
    complete=aggregate(results)
    known=usage([complete["full"],cut["known_usage"]])
    known.update(count=complete["full"]["count"]+cut["metered"],unknown_count=len(cut["unknown_usage"]))
    assert sum(r["phase"]=="start" for p in (root,resume,retry) for r in lines(p/"wire.jsonl"))==(
        known["count"]+known["unknown_count"])
    return dict({k:a[k] for k in same},batches=groups,results=results,interrupted=cut,
                valid=complete,known_including_interruption=known,
                controls={k:dict(samples=s,totals=aggregate(s)) for k,s in controls.items()})


if __name__=="__main__":
    p = Path(sys.argv[1])
    if sys.argv[2]=="--summary":
        report=release(p)
        save(p/"summary.json",report)
        print(report["valid"],report["known_including_interruption"])
        sys.exit(0)
    if sys.argv[2]=="--interrupted":
        result=interrupted(p)
        print(result["state"],result["metered"],result["known_usage"],result["unknown_usage"])
        sys.exit(0)
    rank = int(sys.argv[2])
    final = analyze(p,rank)
    save(p/f"verified-{rank}.json",final)
    print(rank,final["checks"],final["score"],final["full"],final["native"])
