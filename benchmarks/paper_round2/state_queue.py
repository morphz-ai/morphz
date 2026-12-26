"""Resume only never-started cells. Snapshots are frozen before independent workers copy them."""
from concurrent.futures import ThreadPoolExecutor,wait,FIRST_COMPLETED
from pathlib import Path
import time,json,sys,os,hashlib,subprocess,shutil,fcntl,random

domains = ["travel","customer_support","shopping_assistant"]
prefixes = [0,100,10,30]

def order():
    for n in prefixes:
        for i in range(50):
            ds=domains.copy()
            random.Random(f"20261226:{i}").shuffle(ds)
            for d in ds:
                yield d,i,n

def run(m,r):
    guard=(m/'state-queue.pid').open('a+')
    fcntl.flock(guard,fcntl.LOCK_EX|fcntl.LOCK_NB)
    guard.write(str(os.getpid())+'\n')
    guard.flush()
    log=(m/'state-queue.jsonl').open('a',buffering=1)
    def note(**kw):
        log.write(json.dumps(dict(t=time.time(),**kw))+'\n')
    manifest=m/'state-queue.plan.json'
    plan=[dict(domain=d,index=i,experience=n) for d,i,n in order()]
    assert len(plan)==600
    if manifest.exists():
        assert json.loads(manifest.read_text())==plan
    else:
        manifest.write_text(json.dumps(plan,indent=1))
    remaining=list(order())
    active={}
    cold_until=0
    errors=0
    with ThreadPoolExecutor(max_workers=7) as pool:
        while remaining or active:
            slots=int((r/'state-workers').read_text().strip())
            if (r/'STOP').exists():
                return
            if shutil.disk_usage(m).free < (14<<30):
                slots=0
            for item in remaining[:]:
                if len(active)>=slots or time.time()<cold_until:
                    break
                domain,i,n=item
                name=f"hold-{domain}-{i:02d}-n{n}"
                if (r/("me07-"+name)).exists() or (m/'state-cells'/name).exists():
                    remaining.remove(item)
                    continue
                source=m/'train1'/'snap'/str(n)
                frozen=source/(domain+'.sqlite')
                if not frozen.exists():
                    continue
                log_file=m/('me07-train1-'+domain+'.log')
                if not log_file.is_file():
                    continue
                hashes=[l.split()[2] for l in log_file.read_text().splitlines() if l.startswith(f'freeze {n} ')]
                if not hashes:
                    continue
                if len(hashes)!=1 or hashlib.sha256(frozen.read_bytes()).hexdigest()!=hashes[0]:
                    raise RuntimeError("changed snapshot "+name)
                note(label=name,phase='start',snapshot=hashes[0])
                proc=pool.submit(subprocess.run,['bash',str(r/'one07'),str(m),domain,str(i),str(source),name,'formal'])
                active[proc]=name
                remaining.remove(item)
            if not active:
                if remaining:
                    time.sleep(20)
                continue
            for f in wait(active,return_when=FIRST_COMPLETED,timeout=15).done:
                name=active.pop(f)
                result=f.result()
                jobs=list((m/'state-cells'/name/'jobs').glob('*/morphz.json'))
                job=json.loads(jobs[0].read_text()) if len(jobs)==1 else {}
                wire=m/('me07-'+name+'-wire.jsonl')
                rows=[json.loads(l) for l in wire.read_text().splitlines()] if wire.exists() else []
                end=[x for x in rows if x['phase']=='end']
                limit=any(x.get('http') in (401,403,429) for x in end)
                settled=bool(end) and len(end)*2==len(rows) and all(x.get('model')=='gpt-6.3-astra'
                    and x.get('effort')=='high' and x.get('input') is not None for x in end)
                ok=result.returncode==0 and bool(job.get('matched_custom_score')) and settled
                note(label=name,phase='end',rc=result.returncode,verified=ok,
                     scored=job.get('matched_custom_score'),settled=settled,requests=len(end),
                     score=(job.get("trajectory") or {}).get("task_completion_pass"),limited=limit)
                errors=0 if ok else errors+1
                if errors>=3 or limit:
                    cold_until=time.time()+300
                    note(phase='backoff',until=cold_until,errors=errors)
                    errors=0
    note(phase='drained')

if __name__=='__main__':
    run(Path(sys.argv[1]),Path(sys.argv[2]))
