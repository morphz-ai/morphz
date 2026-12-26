"""Compute weighted usage per success and exploratory same-revision contrasts."""
from collections import defaultdict
from math import ceil
from statistics import fmean
from benchmarks.paper_round2.ecs_resume import PARENT, REVISION
from benchmarks.paper_round2.paired_statistics import compare
from benchmarks.paper_round2.reconcile_live import DOMAINS

PLANS={(PARENT,0):150,(PARENT,100):80,(REVISION,10):150,(REVISION,30):150,(REVISION,100):70}
CONTRASTS=((PARENT,100,0),(REVISION,30,10),(REVISION,100,10),(REVISION,100,30))


def aggregate(usages,successes):
    n=len(usages)
    def summed(k):
        terms=[u.get(k) for u in usages]
        return round(sum(terms),2) if n and None not in terms else None
    total={k:summed(k) for k in ('requests','input','cached','output','reasoning','weighted')}
    cost=total['weighted']
    hits=total['cached']
    hit_rate=hits/total['input'] if hits is not None and total['input'] else None
    return dict(tasks=n,passed=successes,hit=hit_rate,
                per_success=cost/successes if cost is not None and successes else None,**total)


def break_even(extra,left,right):
    if not left or not right or None in (extra,*left,*right):
        return None
    assert len(left)==len(right) and extra>=0
    saved=fmean(right)-fmean(left)
    return dict(extra_weighted=round(extra,2),saved_per_attempt=round(saved,3),
                attempts=ceil(extra/saved) if saved>0 else None)


def state_costs(jobs,training):
    buckets=defaultdict(dict)
    arms=[]
    tests=[]
    for job in jobs:
        group=(job['commit'],job['size'])
        key=(job['domain'],job['task'])
        assert group in PLANS and key not in buckets[group]
        assert job['snapshot']==training[key[0]]['prefixes'][str(group[1])]['snapshot']
        buckets[group][key]=job
    def learn(d,n):
        return training[d]['prefixes'][str(n)]['cumulative_training_usage']['weighted']
    for (rev,n),expected in PLANS.items():
        jobs=list(buckets[rev,n].values())
        assert len(jobs)<=expected
        if not jobs:
            continue
        scored=[x for x in jobs if x['valid']]
        raw=[x for x in jobs if x.get('scored')]
        successes=sum(x['score'] for x in scored)
        ux=[x['ux'] for x in scored if x.get('ux') is not None]
        all_cost=aggregate([j['usage'] for j in jobs],successes)
        agent_cost=aggregate([j['roles'].get('agent',{}) for j in jobs],successes)
        fit=sum(learn(d,n) for d in DOMAINS)
        arms.append(dict(commit=rev,experience=n,planned=expected,scored=len(scored),all=all_cost,
            raw_count=len(raw),raw_passed=sum(j['score'] for j in raw),
            ux=fmean(ux) if ux else None,ux_n=len(ux),agent=agent_cost,training=fit,
            amortized_agent_per_success=(fit+agent_cost['weighted'])/successes
                if successes and agent_cost['weighted'] is not None else None))
    for rev,n,b in CONTRASTS:
        a0,b0=buckets[rev,n],buckets[rev,b]
        if len(a0)<PLANS[rev,n] or len(b0)<PLANS[rev,b]:
            continue
        eligible=sorted(a0.keys() & b0.keys())
        assert len(eligible)==min(PLANS[rev,n],PLANS[rev,b])
        pairs=[k for k in eligible if a0[k]['valid'] and b0[k]['valid']]
        if not pairs:
            continue
        estimate=compare({k:a0[k]['score'] for k in pairs},{k:b0[k]['score'] for k in pairs})
        scored=[k for k in eligible if a0[k].get('scored') and b0[k].get('scored')]
        sensitivity=None
        if scored and scored!=pairs:
            sensitivity=compare({k:a0[k]['score'] for k in scored},{k:b0[k]['score'] for k in scored})
        # Include failed tasks in cost, even if they cannot be paired for a score.
        def values(group):
            return [group[k]['roles'].get('agent',{}).get('weighted') for k in eligible]
        def paired_cost(group):
            return aggregate([group[k]['roles'].get('agent',{}) for k in eligible],
                             sum(group[k]['score'] for k in eligible if group[k]['valid']))
        expense=sum(learn(d,n)-learn(d,b) for d in DOMAINS)
        tests.append(dict(commit=rev,experience=n,base=b,eligible=len(eligible),estimate=estimate,
            scored_sensitivity=sensitivity,
            agent=[paired_cost(g) for g in (a0,b0)],
            domains={d:sum(k[0]==d for k in pairs) for d in DOMAINS},
            break_even=break_even(expense,values(a0),values(b0))))
    return dict(arms=arms,contrasts=tests)


def harbor_costs(ecs,usage):
    blocks=[('p0',PARENT,3),('p1',PARENT,1),('p1',REVISION,50)]
    arms=[]
    for phase,revision,plan in blocks:
        for arm in ('morphz','codex'):
            trials={tag:r for tag,r in ecs['trials'].items()
                    if tag.startswith(phase+'-') and tag.endswith('-'+arm) and r['finished']
                    and not (tag.startswith("p1-15-") and r['error']=="ValueError" and not r.get("launch") and not r.get("wire_count"))
                    and ((phase=='p0' or tag.startswith('p1-53-'))==(revision==PARENT))}
            assert len(trials)<=plan
            if not trials:
                continue
            valid=[r for r in trials.values() if r['valid'] and not r['error'] and r['reward'] in (0,1)]
            successes=sum(int(r['reward']) for r in valid)
            u=aggregate([usage.get(k,{}) for k in trials],successes)
            arms.append(dict(phase=phase,commit=revision,arm=arm,plan=plan,valid=len(valid),all=u,
                        elapsed_sum=round(sum(t['elapsed'] for t in trials.values()),3)))
    return arms


def infrastructure(ecs):
    phases=ecs.get('phase_boundaries',[])
    if len(phases)<2:
        return None
    assert [p[1] for p in phases[:2]]==[8,16]
    # Initial power-on from the console, Linux boot for the second phase.
    # Stop marker precedes actual power-off. Rates include original storage.
    cpus=[8,16,8]
    starts=[1798305642,1798309868]
    if len(phases)>=4:
        starts.append(ecs["boot"])
    detail=[]
    for i,start in enumerate(starts):
        cpu=cpus[i]
        rate={8:2.616945,16:4.313}[cpu]
        closed=len(phases)>i*2
        end,cores,tx=phases[2*i] if closed else (ecs['epoch'],cpu,int(ecs['node_tx']))
        assert cpu==cores and end>start
        detail.append(dict(cpu=cpu,hourly=rate,start=start,end=end,closed=closed,
                           seconds=end-start,tx_bytes=tx,cny=(end-start)*rate/3600))
    return dict(windows=detail,estimate=sum(q['cny'] for q in detail),
                tx_gib=sum(q['tx_bytes'] for q in detail)/2**30)
