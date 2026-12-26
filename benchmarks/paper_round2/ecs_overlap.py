"""Use the remaining two CPUs while the two CTR simulators advance in real time."""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import time


RANKS = (18, 22, 25, 26, 27, 28, 29, 31, 37, 42)
LIMITS = (8, 28672)
SIMULATORS = {"p1-17-morphz", "p1-17-codex"}


def plan():
    from ecs_staging import lock
    from ecs_queue import checksum
    from ecs_resume import keep
    doc = lock()
    assert doc["maximum_concurrency"] == 3
    jobs = {r["rank"]: r for r in doc["jobs"]}
    pair = jobs[17]
    assert pair["task"] == "ctr-optimization" and pair["reserve"] == [3, 11264, 14336]
    small = [jobs[n] for n in RANKS]
    for j in small:
        assert j["order"] and j["reserve"] == [2, 4096, 10240]
        assert all(2 * pair["reserve"][i] + j["reserve"][i] <= lim
                   for i, lim in enumerate(LIMITS))
    files = ["staging.lock.json", "skills.lock.json", "continued-staged.sh", "ecs_overlap.py"]
    change = dict(phase="p1", while_active=sorted(SIMULATORS), ranks=RANKS,
                  launch="One additional 2-vCPU, 4096 MiB arm at a time, only during the paired "
                         "48-hour simulation. Preserve task limits, within-pair order and all results. "
                         "Stop admitting work on simulator completion or high load.",
                  reserved_total=[8, 26624, 38912], maximum_concurrency=3,
                  sha256={f: checksum(Path(f)) for f in files})
    keep(Path("overlap.lock.json"), json.dumps(change, indent=1, sort_keys=True) + "\n")
    return small


@contextmanager
def defer_waiter(pid):
    # Hold only the not-yet-started skill scheduler while it waits for the
    # primary lease. Neither simulator nor the lease holder receives a signal.
    handle = os.pidfd_open(pid)
    p = Path("/proc") / str(pid)
    assert (p / "cwd").resolve() == Path.cwd()
    assert (p / "cmdline").read_bytes().split(b"\0")[-3:] == [b"ecs_skills.py", b"--resume", b""]
    assert (p / "wchan").read_text().startswith("locks_lock")
    assert any(f.resolve() == Path("queue.pid").resolve() for f in (p / "fd").iterdir())
    signal.pidfd_send_signal(handle, signal.SIGSTOP)
    try:
        time.sleep(.25)
        assert (p / "stat").read_text().split()[2] == "T"
        yield
    finally:
        signal.pidfd_send_signal(handle, signal.SIGCONT)
        os.close(handle)


def ready():
    names = subprocess.check_output(["docker", "ps", "--format", "{{.Names}}"], text=True)
    live = {n.split("__")[0] for n in names.splitlines()}
    return (live == SIMULATORS and Path("pause-p1").exists() and not Path("stop-sampler").exists()
            and all(not (Path("trials") / k / "result.json").exists() for k in SIMULATORS)
            and shutil.disk_usage(".").free > (38912 + 20480) * 2**20
            and os.getloadavg()[0] < 4 and time.time() < 1798381800)


def run(jobs, waiter):
    assert os.cpu_count() == 8 and ready()
    with Path("overlap.pid").open("x") as guard, Path("queue.jsonl").open("a", buffering=1) as out:
        fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        guard.write(str(os.getpid()))
        guard.flush()
        with defer_waiter(waiter):
            for job in jobs:
                for arm in job["order"]:
                    label = f"p1-{job['rank']:02d}-{arm.lower()}"
                    result = Path("trials") / label / "result.json"
                    assert not result.parent.exists() and not Path(f"receipts/{label}.jsonl").exists()
                    if not ready():
                        return
                    with socket.create_connection(("127.0.0.1", 19837), timeout=3):
                        pass
                    with (Path("logs") / label).open("x") as log:
                        out.write(json.dumps(dict(epoch=time.time(), event="start", label=label,
                                  overlap=17, reserve=job["reserve"])) + "\n")
                        proc = subprocess.run(["bash", "continued-staged.sh", label, arm, job["task"]],
                              stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
                        out.write(json.dumps(dict(epoch=time.time(), event="end", label=label,
                                  overlap=17, rc=proc.returncode, finished=result.exists())) + "\n")
                    if not result.exists() or json.loads(result.read_text()).get("exception_info"):
                        return


if __name__ == "__main__":
    os.umask(0o077)
    jobs = plan()
    if len(sys.argv) == 2:
        run(jobs, int(sys.argv[1]))
