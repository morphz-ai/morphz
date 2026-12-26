"""Seal the STATE result set independently of the ongoing Harbor queue."""
from collections import Counter
import hashlib
import json
from pathlib import Path
import sys
from benchmarks.paper_round2.reconcile_live import read,lines,save,fingerprint,DOMAINS,SIZES
from benchmarks.paper_round2.round2_costs import state_costs, PLANS


def seal(m,d):
    private=m/'analysis'
    jobs=list(lines(private/'state.jobs.jsonl'))
    ledger=list(lines(m/'state-queue.jsonl'))
    starts=[t['label'] for t in ledger if t["phase"]=="start"]
    ends=[t['label'] for t in ledger if t["phase"]=="end"]
    keys={(i['domain'],i['task'],i['size']) for i in jobs}
    assert ledger[-1]['phase']=='drained'
    assert len(jobs)==len(keys)==len(starts)==len(ends)==len(set(starts))==600
    assert set(starts)==set(ends)=={j['label'] for j in jobs}
    assert Counter((j['commit'],j['size']) for j in jobs)==PLANS
    assert all(j['scored'] and j['score'] in (0,1) for j in jobs)
    for dom in DOMAINS:
        ids=[{k for domain,k,n in keys if domain==dom and n==size} for size in SIZES]
        assert all(len(x)==50 and x==ids[0] for x in ids)
    costs=state_costs(jobs,read(d/'training.json'))
    checks=read(private/'projection-checks.json')
    take=('requests','input','cached','output','reasoning','weighted')
    rows=[]
    ordinals={lab:i+1 for i,lab in enumerate(starts)}
    for j in sorted(jobs,key=lambda j:ordinals[j['label']]):
        q=checks[j['label']]
        assert q['matched']==q['expected']==j['roles']['agent']['requests']
        item={k:j[k] for k in ('commit','binary','domain','size','task','snapshot','sha256','valid',
                                'score','ux','unmetered_attempts')}
        item.update(ordinal=ordinals[j['label']],elapsed_s=round(j['elapsed'],3),
                    reasons=q['reasons'],maintenance_space_present=q['warnings'],
                    roles={k:{key:v[key] for key in take} for k,v in j['roles'].items()})
        rows.append(item)
    path=d/'state-observations.jsonl'
    save(path,rows,jsonl=True)
    closed=dict(sha256={p.name:fingerprint(p) for p in [path,d/'state-transition.lock.json',
                           d/'training.json',m/'state-queue.jsonl',m/'state-queue.plan.json']},
                planned=len(starts),finished=len(ends),passed=sum(x['score'] for x in rows),
                metered=sum(x['valid'] for x in rows),metered_passed=sum(x['score'] for x in rows if x['valid']),
                first=min(t['t'] for t in ledger),last=max(t['t'] for t in ledger),
                agent_requests=sum(x['roles']['agent']['requests'] for x in rows),
                critical_projection=sum(x['reasons'].get('critical_projection',0) for x in rows),**costs)
    save(d/'state-results.json',closed)
    print('closed',closed['finished'],'passed',closed['passed'],'complete metering',closed['metered'],
          'agent requests',closed['agent_requests'],'critical',closed['critical_projection'])


if __name__=='__main__':
    seal(*map(Path,sys.argv[1:]))
