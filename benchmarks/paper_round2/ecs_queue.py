"""Run from the experiment directory on the reserved Linux node. Never resubmit an attempted trial."""
import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import time
import tomllib

EXCLUDE = {2:"security", 16:"biological_scope", 20:"live_process_modification",
           23:"biological_scope", 33:"music_source", 34:"cryptanalysis", 35:"cryptanalysis",
           53:"16_vcpu", 56:"security", 62:"music_source"}
FROZEN = "b613e38c2a366233dda5a47799e9e2d91f0c15db"
LOCK = Path("paired.lock.json")
ARM = {"morphz_native":"Morphz", "codex_cli":"Codex"}


def checksum(p):
    h = hashlib.sha256()
    with p.open("rb") as fd:
        for block in iter(lambda:fd.read(1<<20), b""):
            h.update(block)
    return h.hexdigest()


def tree(task, k):
    files = {}
    for f in (task/k).rglob("*"):
        if f.is_symlink():
            raise ValueError(str(f))
        if f.is_file():
            files[str(f.relative_to(task))] = checksum(f)
    return hashlib.sha256(json.dumps(files,sort_keys=True,separators=(",",":")).encode()).hexdigest()


def check_task(row):
    t = Path("tasks") / row["task"]
    r = row["resources"]
    assert checksum(t/"task.toml") == r["config"]
    for part in ["environment","tests"]:
        assert tree(t,part)==r[part+"_sha256"], (str(t),part)
    cfg = tomllib.loads((t/"task.toml").read_text())
    for env in (cfg["environment"],cfg["verifier"]["environment"]):
        assert "@sha256:" in env["docker_image"]
    assert cfg["agent"]["timeout_sec"] == r["agent_s"]
    assert cfg["verifier"]["timeout_sec"] == r["verifier_s"]
    return checksum(t/"instruction.md")


def reserve(row):
    r = row["resources"]
    base = [max(a,b) for a,b in zip(r["main"][:3],r["verifier"][:3])]
    # Sidecars without a declared limit use separate scheduling reserves. No container caps changed.
    for service in r["services"]:
        if not service["main"]:
            base[0] += max(1,service["cpu"] or 0)
            base[1] += 3072
            base[2] += 4096
    return base


def manifest():
    src = Path("../locks/paired.resources.json")
    pre = json.loads(src.read_text())
    cpu = json.loads(Path("../metadata/cpu.registry.json").read_text())
    assert len(pre["rows"]) == len(cpu["tasks"]) == 63
    jobs = []
    for rank, row in enumerate(pre["rows"],1):
        name = row["task"]
        assert rank==row["rank"] and row["resources"]["package"]==cpu["tasks"][name]
        it=dict(rank=rank,task=name,package=cpu["tasks"][name],missing=EXCLUDE.get(rank))
        if not it["missing"]:
            first = ARM[row["first"]]
            pair = [first,"Codex" if first=="Morphz" else "Morphz"]
            it.update(instruction=check_task(row),reserve=reserve(row),order=pair)
        jobs.append(it)
    return dict(dataset=pre["dataset"],seed=pre["seed"],ref=pre["ref"],commit=FROZEN,
                version="codex-cli 0.180.0",model="gpt-6.3-astra",effort="high",window=262144,
                phase="p1",repeats=1,official_timeouts=True,maximum_concurrency=3,
                analysis="one native attempt per eligible arm; keep all reward zeros; no rejudging or substitution; paired estimates only for observed pairs; failures and absent arms listed separately",
                sha256={str(p):checksum(p) for p in [src,Path("pilot.sha256"),Path("trial.sh"),
                   Path("paired_agent.py"),Path("ecs_queue.py"),Path("resource_meter.py")]},jobs=jobs)


def freeze():
    doc=manifest()
    if LOCK.exists():
        assert doc==json.loads(LOCK.read_text()), "lock/drift"
    else:
        with LOCK.open("x") as f:
            json.dump(doc,f,indent=1,sort_keys=True)
    print("verified",sum(j["missing"] is None for j in doc["jobs"]),checksum(LOCK),flush=True)
    return doc


def fits(r, active, free):
    other = [p[1] for p in active.values()]
    cpu,mem,disk=(sum(v[i] for v in [r,*other]) for i in range(3))
    return (len(other)<3 and cpu <= (7 if other else 8) and mem<=28672
            and disk+20480 < free and (r[0]<7 or not other))


def run(doc, before):
    assert not (Path("pause-p1").exists())
    root=Path("trials")
    out=Path("queue.jsonl").open("a",buffering=1)
    def note(**vals):
        out.write(json.dumps(dict(epoch=time.time(),**vals))+"\n")
    for n in (1,3,7):
        for arm in ("morphz","codex"):
            d=json.loads((root/f"p0-{n:02d}-{arm}"/"result.json").read_text())
            assert d.get("verifier_result") and d["exception_info"] is None
    subprocess.run(["sha256sum","--quiet","-c","pilot.sha256"],check=True)
    pending=[]
    for j in doc["jobs"]:
        for a in j.get("order",[]):
            tag=f"p1-{j['rank']:02d}-{a.lower()}"
            if (root/tag).exists() or Path(f"logs/{tag}").exists() or Path(f"receipts/{tag}.jsonl").exists():
                note(event="previous",label=tag,finished=(root/tag/"result.json").is_file())
                continue
            pending.append((tag,a,j))
    active={}
    while pending or active:
        for k,(p,_) in list(active.items()):
            if p.poll() is None:
                continue
            r=root/k/"result.json"
            data=json.loads(r.read_text()) if r.exists() else {}
            note(event="end",label=k,rc=p.returncode,finished=bool(data),
                 reward=(data.get("verifier_result") or {}).get("rewards"),
                 exception=(data.get("exception_info") or {}).get("exception_type"))
            del active[k]
        halt = Path("pause-p1").exists() or time.time()>=before
        if halt and not active:
            note(event="pause",pending=len(pending))
            return
        if pending and not halt:
            tag,arm,job=pending[0]
            free=shutil.disk_usage(".").free//(1<<20)
            if fits(job["reserve"],active,free):
                try:
                    with socket.create_connection(("127.0.0.1",19837),timeout=3):
                        pass
                except OSError:
                    time.sleep(12)
                    continue
                with Path("logs",tag).open("x") as log:
                    proc=subprocess.Popen(["bash","trial.sh",tag,arm,job["task"]],
                        stdout=log,stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL)
                active[tag]=(proc,job["reserve"])
                note(event="start",label=tag,pid=proc.pid,free_mib=free,reserve=job["reserve"])
                pending.pop(0)
            elif not active:
                note(event="insufficient",label=tag,free_mib=free,reserve=job["reserve"])
                return
        if pending or active:
            time.sleep(5)
    note(event="drained")


if __name__ == "__main__":
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    parser.add_argument("--start-before",help="UTC time with offset; omitted for preflight")
    args=parser.parse_args()
    lease=Path("queue.pid").open("a")
    fcntl.flock(lease,fcntl.LOCK_EX|fcntl.LOCK_NB)
    doc=freeze()
    if args.start_before:
        end=dt.datetime.fromisoformat(args.start_before)
        assert end.tzinfo
        lease.write(str(os.getpid())+"\n")
        lease.flush()
        run(doc,end.timestamp())
