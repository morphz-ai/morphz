"""Preserve the initial allocation lock and reserve rank 61 before any scored trials."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time

from ecs_queue import LOCK, ARM, checksum, check_task, freeze

OUT = Path("compose.lock.json")


def amendment():
    doc=freeze()
    row=json.loads(Path("../locks/paired.resources.json").read_text())["rows"][60]
    job=doc["jobs"][60]
    assert job["rank"]==row["rank"]==61 and job["task"]==row["task"]=="payments-pipeline-fix"
    assert job["reserve"]==[11,25600,22528] and ARM[row["first"]]=="Morphz"
    amendment=dict(original=checksum(LOCK),script=checksum(Path("ecs_compose.py")),
        rank=61,task=job["task"],package=job["package"],instruction=check_task(row),
        order=["Morphz","Codex"],phase="p1",repeats=1,concurrency=1,
        difference="Co-schedule on the same temporary tier, one trial at a time. Verifier 8 vCPU plus three unbounded sidecars in the allocation envelope. Same resource declarations, timeouts, runners and scoring. Run the pair as a separate block before the 8 vCPU queue.")
    if OUT.exists():
        assert json.loads(OUT.read_text())==amendment
    else:
        assert not list(Path("trials").glob("p1-*"))
        with OUT.open("x") as f:
            json.dump(amendment,f,indent=1,sort_keys=True)
    print("verified amendment",checksum(OUT),flush=True)
    return amendment


def run_large(large):
    assert os.cpu_count()==16
    assert int(Path("/proc/meminfo").read_text().split()[1]) >= 29*1024*1024
    assert shutil.disk_usage(".").free > 65*(1<<30)
    assert not subprocess.check_output(["docker","ps","-q"]).strip()
    assert Path("/run/mz-27/session").stat().st_mode & 0o077 == 0
    for n in (1,3,7):
        for arm in ("morphz","codex"):
            doc=json.loads(Path(f"trials/p0-{n:02d}-{arm}/result.json").read_text())
            assert doc["exception_info"] is None and doc["verifier_result"]
    subprocess.run(["sha256sum","--quiet","-c","pilot.sha256"],check=True)
    with Path("queue.jsonl").open("a",buffering=1) as log:
        for a in ("morphz","codex"):
            assert Path("trials/p1-53-"+a+"/result.json").is_file()
        for agent in large["order"]:
            tag="p1-61-"+agent.lower()
            prev=Path("trials")/tag
            if prev.exists() or Path("logs",tag).exists():
                assert (prev/"result.json").is_file()
                continue
            assert not Path("pause-p1").exists()
            with socket.create_connection(("127.0.0.1",19837),timeout=3):
                pass
            with Path("logs",tag).open("x") as f:
                log.write(json.dumps(dict(event="start",epoch=time.time(),label=tag,node_vcpu=16))+"\n")
                rc=subprocess.run(["bash","trial.sh",tag,agent,large["task"]],stdout=f,
                    stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL).returncode
                log.write(json.dumps(dict(event="end",epoch=time.time(),label=tag,rc=rc))+"\n")
            assert (prev/"result.json").is_file()


if __name__=="__main__":
    os.umask(0o077)
    lease=Path("queue.pid").open("a")
    fcntl.flock(lease,fcntl.LOCK_EX|fcntl.LOCK_NB)
    large=amendment()
    if sys.argv[1:]==["--start"]:
        run_large(large)
