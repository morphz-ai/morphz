"""Offline analysis. Read the private run directory. Only de-identified aggregates go to the paper."""
from __future__ import annotations

import base64
from collections import Counter, defaultdict
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sys

MODEL="gpt-6.3-astra"
FIELDS=("input","cached","output","reasoning","write")
DOMAINS=("customer_support","shopping_assistant","travel")
SIZES=(0,10,30,100)


def read(path):
    return json.loads(path.read_text())


def lines(path):
    if path.is_file():
        with path.open() as source:
            for s in source:
                if s.endswith("\n"):
                    yield json.loads(s)


def save(path, data, *, jsonl=False):
    path.parent.mkdir(parents=True,exist_ok=True)
    temp=path.with_suffix(path.suffix+".tmp")
    with temp.open("w") as out:
        if jsonl:
            for item in data:
                out.write(json.dumps(item,ensure_ascii=False,separators=(",",":"))+"\n")
        else:
            json.dump(data,out,indent=1,ensure_ascii=False)
            out.write("\n")
    temp.replace(path)


def fingerprint(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def get_wire(m):
    by=defaultdict(list)
    pending={}
    seen=set()
    for file in sorted(m.glob("*-wire.jsonl")):
        label=file.name.removesuffix("-wire.jsonl")
        for r in lines(file):
            k=r["request"]
            if r["phase"]=="start":
                assert k not in pending
                pending[k]=r
                continue
            assert r["phase"]=="end" and pending.pop(k)["digest"]==r["digest"]
            assert (r["requested"],r["requested_effort"])==(MODEL,"high")
            assert r.get("model") in (None,MODEL) and r.get("effort") in (None,"high")
            if r.get("id"):
                assert r["id"] not in seen,"duplicate provider ID requires review"
                seen.add(r["id"])
            key=("ecs/"+r["trial"]) if r.get("trial") else label
            by[key].append(r)
    return by,len(pending)


def total(rows):
    rows=list(rows)
    missing={k:sum(r.get(k) is None for r in rows) for k in FIELDS}
    z={k:sum(r[k] for r in rows) if not missing[k] and rows else None for k in FIELDS}
    z.update(requests=len(rows),missing=missing,
             unknown_model=sum(r.get("model")!=MODEL or r.get("effort")!="high" for r in rows),
             missing_id=sum(not r.get("id") for r in rows),
             non200=sum(r.get("http")!=200 for r in rows),
             disconnected=sum(bool(r.get("disconnect")) for r in rows),
             zero_hits=sum(r.get("cached")==0 for r in rows),hit=None,weighted=None)
    if any(missing[k] for k in ("input","cached","output")):
        known=[r for r in rows if all(r.get(k) is not None for k in ("input","cached","output"))]
        z["known_subtotal"]=total(known)
    if z["input"] and z["cached"] is not None:
        assert all(0<=r["cached"]<=r["input"] for r in rows)
        z["uncached"]=z["input"]-z["cached"]
        z["hit"]=z["cached"]/z["input"]
        if z["output"] is not None:
            z["weighted"]=round(z["uncached"]+0.05*z["cached"]+5*z["output"],2)
    if rows:
        z["elapsed"]=round(max(r["started"]+r["elapsed"] for r in rows)-min(r["started"] for r in rows),3)
        z["sum_request_s"]=round(sum(r["elapsed"] for r in rows),3)
    return z


def match(rows):
    data={}
    for r in rows:
        k=base64.urlsafe_b64encode(bytes.fromhex(r["digest"])[:16]).decode().rstrip("=")
        assert k not in data
        data[k]=r
    return data


def common(a,b):
    if not a or not b or a.get("stride")!=1 or b.get("stride")!=1:
        return None
    if not all(len(w.get("prefixes",[]))==w.get("items") for w in (a,b)):
        return None
    length=0
    for x,y in zip(a["prefixes"],b["prefixes"]):
        if x!=y:
            break
        length+=1
    return length


def mac(m,wire,private):
    reports={}
    pairs={}
    indexed=[]
    candidates=sorted(m.glob("me0[69]*.json"))
    extra=[m/f"reverse-{k}.json" for k in ("shared","isolated")]
    if (m/"order-replay.closed").exists():
        assert all(read(f)["complete"] for f in extra)
        candidates.extend(extra)
    for file in candidates:
        name=file.stem
        if name not in wire:
            continue
        data=read(file)
        report=reports[name]=dict(complete=data.get("complete"),sha256=fingerprint(file),
                                 usage=total(wire[name]),curve=[])
        todo=match(wire[name])
        if "waves" in data:
            steps=data["waves"]
            pairs[name]={r["label"]:r["prompt_hash"] for w in steps for r in w["results"]}
            checks=[r["passed"] and r["terminal"]=="completed" for w in steps for r in w["results"]]
            assert len(pairs[name])==len(checks)
            report["restart_after"]=[r["after"] for r in data["restarts"]]
        elif "turns" in data:
            steps=data["turns"]
            checks=[t.get("passed",t.get("pass",t.get("correct") and t.get("delivered"))) for t in steps]
        else:
            checks=data["sample_matches"]
            report.update(commits=data["commits"],correct=data["correct"])
            steps=[dict(attempts=[r])for r in data["attempts"]]
        report.update(passed=sum(bool(t)for t in checks),planned=len(checks))
        reasons=Counter()
        previous={}
        accum=[]
        progress=0
        for i,t in enumerate(steps,1):
            attempts=t.get("attempts",t.get("rows"))
            if "waves" in data:
                progress+=len(t["results"])
            elif "turns" in data:
                progress+=1
            warning=False
            rebuild=False
            for a in attempts:
                sent=(a.get("cache_wire") or {}).get("request") or a.get("sent")
                r=todo.pop(sent)
                for k in ("input","cached","output"):
                    assert a[k]==r.get(k),(name,i,k)
                accum.append(r)
                reason=a.get("reason")
                reasons[reason or "unknown"]+=1
                s=a.get("session_id")
                prev=previous.get(s) if s else None
                warning |= a.get("maintenance_space") is not None
                rebuild |= bool(a.get("seed"))
                line=dict(batch=name,step=i,progress=progress or None,
                    label=t.get("label",t.get("task")),provider_id=r.get("id"),
                    ordinal=r["ordinal"],wire_id=r["request"],hash=sent,http=r.get("http"),
                    runtime_id=a.get("id"),session=s,thread=a.get("thread_id"),reason=reason,
                    space=a.get("maintenance_space"),receipt=a.get("receipt"),
                    runtime_write=a.get("write_reported"),seed=a.get("seed"),
                    prior_in_session=prev["ordinal"] if prev else None,
                    prefix_items=a.get("matched"),prior_items=a.get("prior"),
                    adjacent_in_capture=accum[-2]["ordinal"] if len(accum)>1 else None,
                    tools_changed=None,route_changed=None,**{k:r.get(k)for k in FIELDS})
                if prev and a.get("schema") and prev.get("schema"):
                    line["tools_changed"]=a["schema"]!=prev["schema"]
                proof=a.get("cache_wire") or {}
                line["session_prefix_items"]=common(prev["proof"],proof) if prev else None
                line["same_cache_key"]=(prev.get("cache_key")==a.get("cache_key")) if prev and a.get("cache_key") else None
                if "results" in t:
                    rt=next((x for x in t["results"] if x.get("session")==s),{})
                    line["label"]=rt.get("label")
                    line["delivery_event"]=rt.get("event")
                    line["terminal"]=rt.get("terminal")
                    line["commits"]=rt.get("commits")
                previous[s]=dict(ordinal=r["ordinal"],proof=proof,schema=a.get("schema"),cache_key=a.get("cache_key"))
                indexed.append(line)
            sums=total(accum)
            report["curve"].append(dict(step=i,progress=progress or None,requests=len(accum),
                                  warning=warning,rebuild=rebuild,weighted=sums["weighted"]))
        assert not todo
        report.update(reasons=dict(reasons),joined=len(accum))
    if pairs:
        assert len(pairs) in (2,4)
        assert all(x==pairs["me09-concurrent-isolated"] for x in pairs.values())
    save(private/"mac.requests.jsonl",indexed,jsonl=True)
    return reports


def state(m,wire,private):
    q=list(lines(m/"state-queue.jsonl"))
    started={r["label"]:r for r in q if r["phase"]=="start"}
    ends={r["label"]:r for r in q if r["phase"]=="end"}
    assert len(started)==sum(r["phase"]=="start" for r in q)
    assert len(ends)==sum(r["phase"]=="end" for r in q)
    assert ends.keys()<=started.keys()
    revision={}
    cut=m/"state-transition.lock.json"
    if cut.is_file():
        lock=read(cut)
        old=list(started)[:lock["before_count"]]
        assert hashlib.sha256(json.dumps(old).encode()).hexdigest()==lock["before_order_sha256"]
        assert old[-1]==lock["last_prior"]
        for index,label in enumerate(started):
            key="parent" if index<len(old) else "commit"
            sha=lock["sha256"]["state-agent-3" if key=="parent" else "state-agent-4"]
            revision[label]=(lock[key],sha)
    buckets=defaultdict(list)
    roles=defaultdict(list)
    jobs=[]
    for name,e in sorted(ends.items()):
        cells=list((m/"state-cells"/name/"jobs").glob("*/morphz.json"))
        if len(cells)!=1:
            assert not e["verified"]
            continue
        j=read(cells[0])
        trial=read(m/"state-cells"/name/"trial.json")
        assert trial["phase"]=="formal" and trial["snapshot"]==started[name]["snapshot"]
        if revision:
            assert revision[name][1]==trial["binary_sha256"], name
        n=int(name.split("-n")[-1])
        d=j["domain"]
        assert d in DOMAINS and n in SIZES
        receipts=j["updated_evaluator_receipts"]
        tags={}
        for k,rr in receipts.items():
            for r in rr:
                assert r["role"]==k and not r["fallback"] and r["applied_reasoning_effort"]=="high"
                assert r["response_id"] not in tags
                tags[r["response_id"]]=k
        w=wire["me07-"+name]
        assert len(w)==e["requests"]
        usage_by_role=defaultdict(list)
        for r in w:
            who=tags.pop(r.get("id"),"agent" if r["stream"] else "unknown")
            usage_by_role[who].append(r)
            roles[who].append(r)
            roles[(d,n,who)].append(r)
        assert not tags
        t=j.get("trajectory") or {}
        good=bool(e["verified"])
        scored=bool(j["matched_custom_score"] and j.get('integrity',{}).get('passed')
                    and e.get('scored') and e["score"]==t.get('task_completion_pass') and e["score"] in (0,1))
        assert not good or scored
        assert not good or (j["matched_custom_score"] and e["score"]==t["task_completion_pass"] and e["score"] in (0,1))
        entry=dict(label=name,domain=d,size=n,task=j["task_file_sha256"],valid=good,
            scored=scored,unmetered_attempts=sum(r.get("input") is None for r in w),
            commit=revision[name][0] if revision else None,binary=trial["binary_sha256"],
            roles={k:total(v) for k,v in usage_by_role.items()},
            score=e["score"],ux=t.get("ux_score"),sha256=fingerprint(cells[0]),
            snapshot=trial["snapshot"],elapsed=j["elapsed_seconds"],usage=total(w))
        jobs.append(entry)
        buckets[(d,n)].append(entry)
    assert len({(j["domain"],j["size"],j["task"]) for j in jobs})==len(jobs)
    save(private/"state.jobs.jsonl",jobs,jsonl=True)
    cells=[]
    for d in DOMAINS:
        for n in SIZES:
            records=buckets[(d,n)]
            valid=[j for j in records if j["valid"]]
            ux=[j["ux"] for j in valid if j["ux"] is not None]
            cells.append(dict(domain=d,training=n,valid=len(valid),passed=sum(j["score"] for j in valid),
                ux=round(sum(ux)/len(ux),5) if ux else None,ux_n=len(ux),attempted=len(records),
                roles={k:total(roles[(d,n,k)]) for k in ("agent","judge","user_simulator","unknown") if roles[(d,n,k)]}))
    return dict(started=len(started),ended=len(ends),valid=sum(j["valid"] for j in jobs),
                scored=sum(j["scored"] for j in jobs),raw_passed=sum(j["score"] for j in jobs if j["scored"]),
                passed=sum(j["score"] for j in jobs if j["valid"]),plan=600,cells=cells,
                roles={k:total(v) for k,v in roles.items() if isinstance(k,str)},
                train={d:total(wire.get("me07-train1-"+d,[]))for d in DOMAINS})


def main(m):
    os.umask(0o077)
    p=m/"analysis"
    by,pending=get_wire(m)
    summary=dict(at=datetime.now(timezone.utc).isoformat(),model=MODEL,effort="high",in_flight=pending,
        total=total(r for rows in by.values() for r in rows),
        local=mac(m,by,p),transfer=state(m,by,p),
        ecs={k[4:]:total(v)for k,v in by.items()if k.startswith("ecs/")})
    save(p/"snapshot.json",summary)
    print(summary["at"],"resolved",summary["total"]["requests"],"in flight",pending,
          "joined",sum(k["joined"]for k in summary["local"].values()),
          "STATE",summary["transfer"]["valid"],"passed",summary["transfer"]["passed"])


if __name__=="__main__":
    main(Path(sys.argv[1]))
