"""Offline report for the three rank-18 runs. Export counts and hashes only."""
from collections import Counter
from pathlib import Path
import sys

from .diagnostic_compare import inspect
from .diagnostic_continuation import wire_counts
from .diagnostic_native_result import check, transport as inspect_transport
from .diagnostic_result import totals
from .diagnostic_work_result import summarize
from .reconcile_live import fingerprint, lines, read, save
from .trace_costs import fixed_hits
from .usage_events import signature


def behavior(work, result):
    groups = work["groups"]
    direct = work["dependencies"]
    read = result["reads"]
    commands = result["commands"]
    return dict(
        action_counts={k:v["count"] for k,v in groups.items()},
        first_source=next(iter(groups["source"]["ordinals"]),None),
        last_source=next(iter(reversed(groups["source"]["ordinals"])),None),
        first_suite_command=next(iter(groups["suite"]["ordinals"]),None),
        first_suite_result=next((s["request"] for s in work["suites"] if s["size"] is not None),None),
        first_failed_suite=next((s["request"] for s in work["suites"] if s["status"]=="failed"),None),
        cas=work["cas"],unmatched=work["unmatched"],pending=work["pending"],
        mixed_exec=sum(d["same_response_write"] for d in direct),
        after_edits_true=sum(d["declared"] is True for d in direct),
        after_edits_skips=dict(Counter(d["skip"] for d in direct if d["skip"])),
        reads=read["counts"],unknown_read_pages=len(read["unknown_pages"]),
        all_seen=read["all_seen"],retired_only=read["retired_only"],
        commands={k:commands[k] for k in ("count","chars","seen","retired_only")})


def early_steps(rows, work, reads, limit=45):
    bound = min(len(rows),limit)
    keys = ("read_only","inspect","source","test_files","suite")
    groups = {k:[i for i in work["groups"][k]["ordinals"] if i<=bound] for k in keys}
    repeated = [i for i in reads["all_seen"] if i<=bound]
    missing = [i for i in reads["unknown_pages"] if i<=bound]
    assert set(repeated)<=set(groups["read_only"]) and set(repeated).isdisjoint(missing)
    return dict(through=bound,usage=totals(rows[:bound]),counts={k:len(v) for k,v in groups.items()},
                all_seen=repeated,unknown_pages=len(missing),
                suites=[s for s in work["suites"] if s["request"]<=bound])


def changed_prefixes(rows, obs, prefix):
    """A fallback can invalidate much more of the sent prefix than the runtime rewrite."""
    assert len(rows)==len(obs)==len(prefix)
    changes = []
    for j in range(1,len(obs)):
        s,t,r = obs[j],prefix[j],rows[j]
        if s["full_previous"]:
            continue
        assert r["ordinal"]==t["ordinal"]==j+1
        changes.append(dict(request=j+1,prior_tools=dict(Counter(rows[j-1]["selected"])),
                  runtime_before=prefix[j-1]["items"],runtime_retained_range=[t["lower"],t["upper"]],
                  sent_before=s["previous_count"],sent_retained=s["retained"],
                  delta=r["view"]["delta_reason"],prior_input=rows[j-1]["input"],
                  input=r["input"],cached=r["cached"]))
    return changes


def split_cut(attempts, wire):
    starts = [w for w in wire if w["phase"]=="start"]
    ends = {w["request"]:w for w in wire if w["phase"]=="end"}
    n = len(starts)
    assert n==len(ends)>0 and len(wire)==2*n
    assert len({w["request"] for w in starts})==n
    assert {w["request"] for w in starts}==set(ends)
    good, excluded = attempts[:n],attempts[n:]
    assert len(good)==n and all(t["usage"] and t["response"] and t["status"]==200 for t in good)
    assert [t["status"] for t in excluded]==[429,400,400,400]
    assert all(not t["response"] and not t["usage"] for t in excluded)
    assert not {t["sha"] for t in excluded}.intersection(w["runtime_digest"] for w in wire)
    return starts,ends,good,excluded


def cut(root,lock,obs):
    assert not (root/"result-18.json").exists()
    d = read(root/"interrupted-evidence-18.json")
    assert d["files"]["agent/instruction.md"]==lock["cases"][0]["instruction"]
    wire = list(lines(root/"wire.jsonl"))
    starts,ends,good,excluded = split_cut(d["attempts"],wire)
    events = d["events"]
    assert len(good)==len(obs)==len(events["requests"])==103
    rows = []
    for i,(s,t,u,r) in enumerate(zip(starts,obs,good,events["requests"]),1):
        w = ends[s["request"]]
        assert s["ordinal"]==w["ordinal"]==r["ordinal"]==i
        assert s["trial"]==w["trial"]==t["trial"]=="d-18-morphz"
        assert s["runtime_digest"]==w["runtime_digest"]==u["sha"]==r["digest"]
        assert s["digest"]==w["digest"]==t["digest"]
        assert w["http"]==200 and w["model"]==lock["model"] and w["effort"]==lock["effort"]
        assert u["model_matches"] and u["high"] and u["tool_count"]==t["tool_count"]==11
        usage = {k:u[k] for k in ("input","cached","output","reasoning")}
        assert all(v==w[k] for k,v in usage.items())
        rows.append(dict(ordinal=i,key=signature(r),digest=u["sha"],outbound_digest=w["digest"],
                         native18=w["native18"],view=r["view"],started=s["started"],
                         selected=[c["name"] for c in r["selected"]],**usage))
    runtime = inspect(rows,events,d["prefix"],d["transactions"],d["revisits"])
    transport = inspect_transport(rows,obs,d["prefix"],"B")
    continuation = dict(**d["continuation"],**wire_counts(root/"messages.jsonl"))
    work = summarize(rows,d["work"])
    state = dict(state="interrupted",completed=False,verifier_run=False,in_flight=0,
                 local_rejections=dict(Counter(str(t["status"]) for t in excluded)),
                 last_return=good[-1]["t"]+good[-1]["elapsed"],snapshot=d["manifest"])
    live = dict(reward=None,tests=None,subscores=None,reads=events["reads"],commands=events["commands"],
                full=totals(rows),ex_first=totals(rows[1:]),first=totals(rows[:1]),
                retained_all=transport["full_sent_prefix"],fixed=list(fixed_hits(rows,5)))
    save(root/"interrupted-joined-18.jsonl",rows,jsonl=True)
    return live,rows,runtime,transport,continuation,work,d["prefix"],state


def completed(root,base,arm,lock,obs):
    live = read(root/"result-18.json")
    assert live["reward_valid"] and live["agent_rc"]==0 and live["events_verified"]
    assert not live["exception"] and not live["missing_usage"]
    rows = list(lines(root/"joined-18.jsonl"))
    assert len(rows)==len(obs)==live["attempts"]==live["profile_match_count"]
    assert live["full"]==totals(rows) and live["ex_first"]==totals(rows[1:])
    evidence = read(root/"evidence-18.json")
    assert evidence["task_checksum"]==lock["cases"][0]["task_checksum"]
    assert evidence["sha256"]["agent/instruction.md"]==lock["cases"][0]["instruction"]
    assert read(root/"ctrf-18.json")["sha"]==evidence["sha256"]["verifier/ctrf.json"]
    assert len(live["subscores"])==live["tests"]["tests"]
    assert sum(s=="passed" for s in live["subscores"])==live["tests"]["passed"]
    continuation = read(root/"continuation-counts.json")
    assert all(continuation[k]==v for k,v in wire_counts(root/"messages.jsonl").items())
    if arm=="A":
        assert all(s["digest"]==r["digest"] for s,r in zip(obs,rows))
        assert not any(continuation[k] for k in ("function_call","function_call_output","reasoning"))
        runtime = read(root/"comparison.json")["18"]["diagnostic"]["evidence"]
        transport = None
    else:
        audit = check(root,base)
        runtime,transport = audit["runtime"],audit["transport"]
    work = summarize(rows,read(root/"work-new-18.json"))
    assert work==read(root/"work-comparison-18.json")["new"]
    state = dict(state="completed",completed=True,verifier_run=True,in_flight=0)
    return live,rows,runtime,transport,continuation,work,read(root/"new-prefix-18.json"),state


def one(root, base, arm):
    plan = read(root/"plan.json")
    lock = read(base/"diagnostic-13bb.lock.json")
    assert plan.get("arm","A")==arm
    assert plan["jobs"]==read(base/"plan.json")["jobs"]
    assert arm=="A" or plan["phase"]=="transport-only"
    assert all(plan[k]==lock[k] for k in ("commit","model","window","effort","tree","source",
        "ranks","attempts_per_rank","prewarm","permissions","paired_lock"))
    for name in ("diagnostic_agent.py","run-one","diagnostic_meter.py","observer.sha256",
                 "inputs.sha256","bin.sha256","images.ok","version.txt"):
        assert fingerprint(root/name)==fingerprint(base/name)
    # The launcher has one different cd line per isolated directory.
    launch = (root/"diagnostic.sh").read_text().splitlines()
    original = (base/"diagnostic.sh").read_text().splitlines()
    assert launch[2].startswith("cd /opt/morphz-paper-r2/")
    assert launch[:2]+launch[3:]==original[:2]+original[3:]
    obs = list(lines(root/"messages.jsonl"))
    assert all(s["tools"][0]==lock["first_request_tools_sha256"] for s in obs)
    if arm=="B":
        live,rows,runtime,transport,continuation,work,prefix,state = cut(root,lock,obs)
    else:
        live,rows,runtime,transport,continuation,work,prefix,state = completed(root,base,arm,lock,obs)
    if transport:
        counts = transport["counts"]
        assert counts["complete_stream"]==len(rows)
        assert counts["sent_with_native_call"]==counts["sent_with_native_result"]==transport["modes"]["native"]
        assert bool(counts["added_encrypted"])==(arm=="C")
        assert continuation["function_call"]==counts["sent_with_native_call"]
        assert continuation["reasoning"]==counts["sent_with_reasoning"]
    assert continuation["previous_response_id_present"]==0
    visits = runtime["revisits"]["recall"]
    files = ["bin.sha256","inputs.sha256","observer.sha256","diagnostic.sha256","plan.json",
             "diagnostic_meter.py","round2_meter.py","diagnostic_agent.py","diagnostic.sh",
             "wire.jsonl","messages.jsonl","resources.jsonl"]
    if state["completed"]:
        files += ["result-18.json","joined-18.jsonl","new-prefix-18.json","new-maintenance-18.json",
                  "new-revisits-18.json","work-new-18.json","evidence-18.json","ctrf-18.json",
                  "continuation-counts.json"]
    else:
        files += ["interrupted-evidence-18.json","interrupted-joined-18.jsonl"]
    if arm!="A":
        files += ["native18.py","meter.patch"]
    details = changed_prefixes(rows,obs,prefix)
    changed = [d["request"] for d in details]
    assert len(changed)+live["retained_all"]==len(rows)-1
    return dict(
        **state,score=live["reward"],tests=live["tests"],subscores=live["subscores"],
        first=live["first"],full=live["full"],ex_first=live["ex_first"],
        complete_prefix=live["retained_all"],changed=changed,plateaus=len(live["fixed"]),
        prefix_details=details,changed_usage=totals([rows[i-1] for i in changed]),
        read_only_usage=totals([rows[i-1] for i in work["groups"]["read_only"]["ordinals"]]),
        selected=runtime["selected"],behavior=behavior(work,live),
        early=early_steps(rows,work,live["reads"]),
        retirements=runtime["retirements"],rebuilds=runtime["rebuilds"],delta=runtime["delta"],
        recalls=[{k:r.get(k) for k in ("ordinal","retired_at","source","verified","chars")} for r in visits],
        continuation=continuation,transport=transport,
        hashes={f:fingerprint(root/f) for f in files})


if __name__=="__main__":
    a,b,c,out = map(Path,sys.argv[1:])
    results = {k:one(root,a,k) for k,root in zip("ABC",(a,b,c))}
    for name in ("native18.py","meter.patch","round2_meter.py"):
        assert results["B"]["hashes"][name]==results["C"]["hashes"][name]
    assert len({results[k]["hashes"]["wire.jsonl"] for k in results})==3
    lock = read(a/"diagnostic-13bb.lock.json")
    save(out,dict(scope="ME-08 rank 18, diagnostic only",order=["A","C","B"],baseline=lock,arms=results))
