"""Task-level matched estimates, separately for STATE and the eligible CPU stratum."""
from __future__ import annotations
import hashlib
import json
import random
from collections import defaultdict
from pathlib import Path

from benchmarks.harbor.summarize_me08_full89_pair import exact_two_sided, wilson_95
from benchmarks.paper_round2.reconcile_live import read,lines,DOMAINS,SIZES,save

SEED=20261226
RESAMPLES=10000


def compare(left,right,*,samples=RESAMPLES):
    if any(x not in (0,1) for x in [*left.values(),*right.values()]):
        raise ValueError("Comparisons require observed binary scores")
    both=sorted(left.keys() & right.keys())
    n=len(both)
    base=dict(pairs=n,left_available=len(left),right_available=len(right))
    if not n:
        return base
    l=[left[t] for t in both]
    r=[right[t] for t in both]
    delta=[a-b for a,b in zip(l,r)]
    wins=delta.count(1)
    losses=delta.count(-1)
    rng=random.Random(SEED)
    draws=sorted(sum(rng.choices(delta,k=n))/n for _ in range(samples))
    return dict(**base,passed=[sum(l),sum(r)],only=[wins,losses],both_pass=sum(l)-wins,
                both_fail=n-sum(l)-losses,rate_difference=sum(delta)/n,
                rate_wilson_95=[wilson_95(sum(z),n) for z in (l,r)],
                paired_bootstrap_95=[draws[int(samples*.025)],draws[int(samples*.975)]],
                mcnemar_exact_two_sided=exact_two_sided(wins,losses))


def wire_signature(items):
    props=("digest","id","model","effort","http","input","cached","output","reasoning")
    a=[[r.get(k) for k in props]for r in sorted(items,key=lambda x:str(x.get("id")))]
    return hashlib.sha256(json.dumps(a).encode()).hexdigest()


def ledger_by_task(m):
    w=defaultdict(list)
    for f in m.glob("ecs-*-wire.jsonl"):
        for r in lines(f):
            if r["phase"]=="end" and r.get("trial"):
                w[r["trial"]].append(r)
    return w


def evidence(m,ecs):
    w=ledger_by_task(m)
    rows={}
    for tag,r in ecs["trials"].items():
        if not tag.startswith(("p0-","p1-")) or not r["finished"]:
            continue
        expected=("codex-cli 0.180.0" if tag.endswith("codex") else
                  "morphz 0.1.5 (git b613e38c2a366233dda5a47799e9e2d91f0c15db)")
        checked=bool(r["launch"]==expected and r["launch_rc"]==0)
        matching=bool(w[tag] and r.get("wire_signature")==wire_signature(w[tag]))
        physical=bool(w[tag] and all(u.get("model")=="gpt-6.3-astra"and u.get("effort")=="high" for u in w[tag]))
        rows[tag]=dict(binary=checked,meter=matching,physical=physical,
             result=r["result"],reward=r["reward"],valid=r["valid"],error=r["error"])
    return rows


def matched_state(jobs):
    scores=defaultdict(dict)
    snap={}
    seen=set()
    for j in jobs:
        k=(j["domain"],j["size"],j["task"])
        assert k not in seen and k[0] in DOMAINS and k[1] in SIZES
        seen.add(k)
        assert snap.setdefault(k[:2],j["snapshot"])==j["snapshot"]
        if j["valid"]:
            scores[k[1]][(k[0],k[2])]=j["score"]
    ref=scores[0]
    result={}
    for n in (100,10,30):
        left=scores[n]
        obs=left.keys() & ref.keys()
        if not obs:
            continue
        domain_count={d:sum(dom==d for dom,_ in obs) for d in DOMAINS}
        result[str(n)]=dict(by_domain=domain_count,
            estimate=compare(left,ref) if all(v==50 for v in domain_count.values()) else None)
    return result


def stats(m,pairs,ecs):
    both={n:(x,y)for n,_,x,y,_ in pairs if type(x)==type(y)==int}
    checks=evidence(m,ecs)
    q=compare({n:v[0]for n,v in both.items()},{n:v[1]for n,v in both.items()}) if len(both)==54 else None
    o=dict(seed=SEED,replicates=RESAMPLES,cpu_complete_pairs=len(both),cpu_eligible=54,
           cpu_estimate=q,verified=checks,
           state=matched_state(lines(m/"analysis/state.jobs.jsonl")))
    save(m/"analysis/comparison.json",o)
    return o
