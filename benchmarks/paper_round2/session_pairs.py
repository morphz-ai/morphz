"""Paired isolated/shared trials. Identical schedule, two simultaneously admitted inputs per wave."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from work_cost import aggregate, digest, environment, record, require, RATES
from work_cost_branches import MODEL, clean, verify_receipts
from work_cost_long import long_tasks

TOPICS = ('chat/reply', 'runtime/thread_terminal', 'runtime/model_attempt_state',
          'runtime/model_usage','chat/context_tx_committed','chat/assistant_call')

def wave(env, messages):
    meter, ipc, conn, api, sid = env
    first=len(meter.rows)
    mark=conn.execute("SELECT coalesce(max(rowid),0) FROM events").fetchone()[0]
    pending=[]
    for target,label,text,answer in messages:
        msg=ipc({'text':text,'id':label,'posture':'work'})
        msg["activation"].update(dispatch_mode="parallel",reasoning_effort="high")
        pending.append((target,msg))
    start=time.monotonic()
    barrier=Barrier(len(pending))
    def send(pair):
        target,msg=pair
        barrier.wait(15)
        t=time.monotonic()-start
        accepted=api("sessions/"+target+"/io/messages",msg)
        return accepted["event_id"], t, time.monotonic()-start
    with ThreadPoolExecutor(max_workers=len(pending)) as workers:
        accepted=list(workers.map(send,pending))
    events=[]
    roots={}
    terminals={}
    while time.monotonic()-start<650:
        for event,_,_ in accepted:
            if event not in roots:
                row=conn.execute('SELECT id FROM threads WHERE root_turn_id=? LIMIT 1',(event,)).fetchone()
                if row:
                    roots[event]=row[0]
        batch=conn.execute('SELECT rowid,topic,payload FROM events WHERE rowid>? ORDER BY rowid LIMIT 48',(mark,)).fetchall()
        for mark,topic,body in batch:
            if topic in TOPICS:
                data=json.loads(body)
                events.append((topic,data))
                if topic=="runtime/thread_terminal":
                    terminals[data['thread_id']]=data.get('terminal_kind')
        if len(batch)<48 and len(roots)==len(pending) and all(t in terminals for t in roots.values()):
            break
        time.sleep(.12)
    else:
        raise TimeoutError("missing terminal receipts")
    wire=meter.rows[first:]
    used=verify_receipts(events,wire)
    scored=[]
    for (target,label,text,answer),(event,t,ack) in zip(messages,accepted):
        root=roots[event]
        replies=[p.get("text","") for k,p in events if k=="chat/reply" and p.get('thread_id')==root]
        scoped=[a for a in used if a['session_id']==target]
        require(scoped,'missing usage for '+label)
        scored.append(dict(label=label,session=target,root=root,event=event,sent=t,accepted=ack,
                           terminal=terminals[root],replies=len(replies),expected=answer,
                           actual=[x[:160] for x in replies],prompt_hash=digest(text),
                           passed=len(replies)==1 and clean(replies[0])==clean(answer),
                           commits=sum(k=='chat/context_tx_committed' and p.get('session_id')==target for k,p in events)))
    return dict(elapsed=time.monotonic()-start,results=scored,attempts=used)

def run(binary,out,shared,probe):
    require(not out.exists(),'do not overwrite')
    report=dict(shared=shared,pilot=probe,model=MODEL,effort="high",parallelism=2,complete=False,
                binary=hashlib.sha256(binary.read_bytes()).hexdigest(),waves=[],restarts=[])
    record(out,report)
    with TemporaryDirectory() as d, environment(binary,MODEL,"registered",Path(d),max_requests=150) as env:
        meter,ipc,c,api,a=env
        b="review-peer"
        context=c.execute("SELECT context_id FROM sessions WHERE id=?",(a,)).fetchone()[0]
        mount={'type':'existing_context','context_id':context} if shared else {'type':'new_blank_context','context_id':'other-context'}
        msg={'id':b,'title':'Audit B','agent_id':api('admin/status')['agent_id'],'mount':mount}
        if shared:
            msg['context_sharing']='shared'
        api("sessions",msg)
        contexts=dict(c.execute("SELECT id,context_id FROM sessions WHERE id IN (?,?) LIMIT 2",(a,b)))
        require(len(contexts)==2 and ((contexts[a]==contexts[b])==shared),"mount failed")
        report['contexts']=contexts
        attempts=[]
        def submit(pair):
            value=wave(env,pair)
            report['waves'].append(value)
            attempts.extend(value['attempts'])
            report['totals']=aggregate(attempts,RATES[MODEL])
            record(out,report)
            print([(x['label'],x['passed']) for x in value['results']],len(value['attempts']),flush=True)
        def restart():
            then=time.monotonic()
            meter.restart_runtime()
            for s in (a,b):
                require(c.execute("SELECT context_id FROM sessions WHERE id=?",(s,)).fetchone()[0]==contexts[s],"restart mount mismatch")
            report['restarts'].append(dict(after=len(report['waves']),elapsed=time.monotonic()-then))
            record(out,report)
        data=long_tasks()
        seq=data[:1] if probe else data
        for i,(label,q,answer,_) in enumerate(seq,1):
            number=71*i+983
            ctrl=(b,f"parallel-{i}",f"独立复核第{i}次。{number} 加 31 等于多少？只回复整数，不调用工具。",str(number+31))
            submit([(a,label,q,answer),ctrl])
            if i in ([1] if probe else [5,16,28]):
                token=hashlib.sha256(f"r2-audit-{i}-20261227".encode()).hexdigest()[:10].upper()
                submit([(b,f"publish-{i}",f"请用一次 context_tx 创建新的持久认知帧 auditcode{i}，唯一字段 code，值为 {token}。保留其他记录，成功后只回复 OK。","OK")])
                restart()
                prompt=f"仅查看当前可见的认知帧 auditcode{i}。若有，只回复其 code 的原值。没有此帧只回复 UNKNOWN。不要猜测，不要联系其他会话。"
                submit([(a,f"boundary-{i}",prompt,token if shared else "UNKNOWN"),(b,f"self-{i}",prompt,token)])
        require(len(attempts)==len(meter.rows),'unaccounted requests')
        report['complete']=True
        record(out,report)

if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('--bin',type=Path,required=True)
    p.add_argument('--out',type=Path,required=True)
    p.add_argument('--shared',action='store_true')
    p.add_argument('--probe',action='store_true')
    a=p.parse_args()
    run(a.bin.resolve(),a.out,a.shared,a.probe)
