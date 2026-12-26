"""Offline audit of model_usage in completed, isolated databases. No prompt or account fields."""
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
import base64
import collections
import json
import os
import re
import shutil
import sqlite3
import sys

QUERY = """SELECT rowid, json_extract(payload,'$.cache_wire.request'),
                  json_extract(payload,'$.context_shadow.view.delta_reason'),
                  json_extract(payload,'$.context_shadow.view.maintenance_space') IS NOT NULL,
                  json_extract(payload,'$.context_shadow.view.retry'),
                  json_extract(payload,'$.usage.input_tokens'),
                  json_extract(payload,'$.usage.cached_input_tokens'),
                  json_extract(payload,'$.usage.output_tokens'),
                  json_extract(payload,'$.usage.reasoning_tokens'),
                  json_extract(payload,'$.model'), json_extract(payload,'$.effective_reasoning_effort')
           FROM events INDEXED BY idx_events_topic
           WHERE topic='runtime/model_usage' AND rowid>?
           ORDER BY rowid LIMIT 16"""


def records(db,after=0):
    while True:
        batch=db.execute(QUERY,(after,)).fetchall()
        for row in batch:
            after=row[0]
            yield row[1:]
        if len(batch)<16:
            return


def extract(file,after=0):
    # Read the original WAL together with the database. SQLite can write shared memory, so
    # open a separate snapshot even for a read-only connection. Do not use immutable=1.
    with TemporaryDirectory() as temp:
        path=Path(temp)/'copy.sqlite'
        for suffix in ('','-wal'):
            src=Path(str(file)+suffix)
            if src.is_file():
                assert not src.is_symlink()
                shutil.copyfile(src,str(path)+suffix)
        with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True)) as db:
            yield from records(db,after)


def harbor():
    for result in sorted(Path('trials').glob('p[01]-*-morphz/result.json')):
        label=result.parent.name
        if not re.fullmatch(r'(?:p[01]-\d{2}|p1-15s)-morphz',label):
            continue
        db=result.parent/'agent/morphz.db'
        if db.is_file() and not db.parent.is_symlink():
            for row in extract(db):
                print(json.dumps([label,*row]))


def signature(row):
    return base64.urlsafe_b64encode(bytes.fromhex(row["digest"])[:16]).decode().rstrip("=")


def check(events,wire,*,filtered=False):
    events=list(events)
    keys=('input','cached','output','reasoning','model','effort')
    groups=collections.defaultdict(list)
    for row in wire:
        groups[signature(row)].append(row)
    count=collections.Counter()
    stats=dict(expected=len(wire),rows=0,matched=0,ambiguous=0,unmatched=0,
               missing_reason=0,warnings=0,critical_projection=0,critical_retry=0)
    stats['digest_matches']=stats['ordered_usage_matches']=0
    # The STATE proxy narrows the tool list before hashing. An exact ordered
    # usage vector for the entire isolated task is weaker than a payload match.
    ordered=sorted(wire,key=lambda r:r['ordinal'])
    serial=(filtered and len(events)==len(wire) and
            all(tuple(e[4:])==tuple(w.get(k) for k in keys) for e,w in zip(events,ordered)))
    for i,(digest,reason,warning,retry,*usage) in enumerate(events):
        stats['rows']+=1
        if serial:
            digest=signature(ordered[i])
        candidates=groups.get(digest,[])
        if len(candidates)!=1:
            stats["ambiguous" if candidates else "unmatched"]+=1
            continue
        row=candidates[0]
        if any(row.get(k)!=v for k,v in zip(keys,usage,strict=True)):
            stats['unmatched']+=1
            continue
        del groups[digest]
        stats['matched']+=1
        stats['ordered_usage_matches' if serial else 'digest_matches']+=1
        count[reason or 'unknown']+=1
        stats['missing_reason']+=int(reason is None)
        stats['warnings']+=int(warning)
        if reason=='critical_projection':
            stats['critical_projection']+=1
            stats['critical_retry']+=int(bool(retry))
    stats['reasons']=dict(count)
    return stats


def analyze(m,d):
    from benchmarks.paper_round2.reconcile_live import lines,save
    from benchmarks.paper_round2.paired_statistics import ledger_by_task
    from benchmarks.paper_round2.ecs_resume import PARENT, REVISION
    out=m/'analysis'
    counts=collections.defaultdict(collections.Counter)
    def add(scope,data):
        counts[scope].update({k:v for k,v in data.items() if k!='reasons'})
    detail={}
    cuts={}
    for job in lines(out/'state.jobs.jsonl'):
        label=job['label']
        assert re.fullmatch(r'hold-[a-z_]+-\d{2}-n\d+',label)
        assert job['commit'] in (PARENT,REVISION)
        db=list((m/'state-cells'/label/'scratch').glob('*/morphz.sqlite'))
        wire=[r for r in lines(m/f'me07-{label}-wire.jsonl') if r['phase']=='end' and r['stream']]
        assert len(db)<=1
        snap=m/'train1'/'snap'/str(job['size'])/(job['domain']+'.sqlite')
        if snap not in cuts:
            assert not Path(str(snap)+'-wal').exists()
            with closing(sqlite3.connect(snap.as_uri()+'?mode=ro&immutable=1',uri=True)) as src:
                cuts[snap]=src.execute("SELECT COALESCE(MAX(rowid),0) FROM events").fetchone()[0]
        stats=check(extract(db[0],cuts[snap]) if db else [],wire,filtered=True)
        detail[label]=stats
        add(f"ME-07 {job['commit'][:9]} n={job['size']}",stats)
    for row in lines(out/'mac.requests.jsonl'):
        add(row["batch"],dict(expected=1,matched=1,rows=1,digest_matches=1,
            critical_projection=int(row["reason"]=="critical_projection"),
            missing_reason=int(row['reason'] is None)))
    by_trial=collections.defaultdict(list)
    for label,*row in lines(out/'ecs.usage.jsonl'):
        by_trial[label].append(row)
    for label,wire in ledger_by_task(m).items():
        if not label.endswith('-morphz') or label not in by_trial:
            continue
        stats=check(by_trial[label],wire)
        detail[label]=stats
        rev=PARENT if label.startswith(('p0-','p1-53-')) else REVISION
        add(f'ME-08 {label[:2]} {rev[:9]}',stats)
    save(out/'projection-checks.json',detail)
    save(d/'projection-coverage.json',dict(sorted(counts.items())))
    print('Covered events',sum(x['matched'] for x in counts.values()),
          'out of',sum(x['expected'] for x in counts.values()),
          'critical',sum(x['critical_projection'] for x in counts.values()))


if __name__=='__main__':
    os.umask(0o077)
    if sys.argv[1:]==['--harbor']:
        harbor()
    else:
        analyze(*map(Path,sys.argv[1:]))
