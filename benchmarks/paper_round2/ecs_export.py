"""Read-only ECS verification summary. No model messages, command outputs or environment values."""
from collections import defaultdict
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import time

def when(s):
    return datetime.fromisoformat(s).timestamp()

def sha(p):
    if not p.is_file() or p.is_symlink():
        return None
    h=hashlib.sha256()
    with p.open("rb") as src:
        for block in iter(lambda:src.read(1<<20),b""):
            h.update(block)
    return h.hexdigest()

def read(p):
    if p.is_file() and not p.is_symlink():
        try:
            return json.loads(p.read_text())
        except json.JSONDecodeError:
            return {}
    return {}

def duration(j):
    if j and j.get("finished_at") and j.get("started_at"):
        return round(when(j["finished_at"])-when(j["started_at"]),3)

def export():
    sampled=defaultdict(list)
    overlap=set()
    if Path("queue.jsonl").is_file():
        with Path("queue.jsonl").open() as src:
            for row in src:
                if not row.endswith("\n"):
                    continue
                event=json.loads(row)
                if event.get('event')=='start' and event.get('overlap')==17:
                    overlap.add(event['label'])
    last=None
    minimum=None
    with Path("resources.jsonl").open() as log:
        for line in log:
            if not line.endswith("\n"):
                continue
            r=json.loads(line)
            if "free" not in r:
                continue
            last=r["epoch"]
            minimum=min(r["free"],minimum or r["free"])
            for x in r["containers"]:
                if not x.get("missing"):
                    sampled[x["name"].split("__")[0]].append((last,x))
    info={}
    for trial in sorted(Path("trials").iterdir()):
        if not re.fullmatch(r"(?:p[01]-\d{2}|p1-15s)-(codex|morphz)|smoke-[a-z0-9-]+",trial.name):
            continue
        doc=read(trial/"result.json")
        launch=read(trial/"agent/launch-check.json")
        rc=read(trial/"agent/exit.json").get("rc")
        reward=((doc.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        record=dict(ctr_overlap=trial.name in overlap,skill=read(trial/"agent/skill.setup.json").get("sha256"),result=sha(trial/"result.json"),launch=launch.get("version","").strip()[:96],
                    launch_rc=launch.get("rc"),agent_rc=rc,task_checksum=doc.get("task_checksum"),
                    reward=reward,valid=doc.get("reward_valid"),started=doc.get("started_at"),
                    finished=doc.get("finished_at"),elapsed=duration(doc),
                    error=(doc.get("exception_info") or {}).get("exception_type"),
                    evidence={k:sha(trial/k)for k in ["agent/instruction.md","agent/launch-check.json",
                        "verifier/test-stdout.txt","verifier/reward.txt","agent/exit.json"]},
                    phases={k:duration(doc.get(k)) for k in ["environment_setup","agent_setup","agent_execution","verifier"]})
        samples=sampled[trial.name]
        if samples:
            latest={}
            peak=defaultdict(int)
            for t,s in samples:
                latest[s["id"]]=s["cpu"]
                peak[t]+=s.get("memory") or 0
            record["resources"]=dict(samples=len(peak),containers=len(latest),sample_sum_peak=max(peak.values()),
                largest_container=max(s.get("peak") or 0 for t,s in samples),
                **{k:sum(v.get(k,0) for v in latest.values())for k in ["usage_usec","throttled_usec","nr_periods","nr_throttled"]})
        source=Path("receipts")/(trial.name+".jsonl")
        if source.is_file():
            witness=[]
            with source.open() as f:
                for line in f:
                    if not line.endswith("\n"):continue
                    b=json.loads(line)
                    u=b.get("usage") or {}
                    witness.append([b.get("sha"),b.get("id"),b.get("returned"),b.get("effort"),b.get("status"),
                           u.get("input_tokens"),(u.get("input_tokens_details") or {}).get("cached_tokens"),
                           u.get("output_tokens"),(u.get("output_tokens_details") or {}).get("reasoning_tokens")])
            record["wire_count"]=len(witness)
            record["wire_signature"]=hashlib.sha256(json.dumps(sorted(witness,key=lambda x:str(x[1]))).encode()).hexdigest()
        info[trial.name]=record
    boundaries=[list(map(int,line.split())) for line in Path('uptime.phase').read_text().splitlines()]
    print(json.dumps(dict(epoch=time.time(),trials=info,last_sample=last,min_free=minimum,
         phase_boundaries=boundaries,boot=int(next(x.split()[1] for x in Path('/proc/stat').read_text().splitlines() if x.startswith('btime '))),
         continuation=sha(Path('continuation.lock.json')),compose=sha(Path('compose.lock.json')),
         skills=sha(Path('skills.lock.json')),overlap=sha(Path('overlap.lock.json')),
         plan=sha(Path("paired.lock.json")),large=sha(Path("large.lock.json")),
         node_tx=Path("/sys/class/net/eth0/statistics/tx_bytes").read_text().strip())))
if __name__=="__main__":
    export()
