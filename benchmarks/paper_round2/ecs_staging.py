"""Resume unstarted 8-vCPU pairs after verifying the Harbor artifact handoff."""
import argparse
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import subprocess
from ecs_resume import prepare, pending_scope, keep, replace_once
from ecs_queue import checksum


def lock():
    doc=prepare()
    # The enclosing trial and receipt trees stay private to the SSH account. Inside
    # each private tree Harbor stages directories read by a non-root verifier.
    for parent in (Path.cwd(),Path('trials'),Path('receipts'),Path('logs')):
        assert parent.is_dir() and not parent.is_symlink() and parent.stat().st_mode&0o077==0
    assert Path("/run/mz-27/session").stat().st_mode&0o077==0
    modes=json.loads(Path('staging-receipt.json').read_text())
    assert [(r["umask"],r["readable"])for r in modes]==[('0o77',False),('0o22',True)]
    source=Path('continued.sh').read_text()
    keep(Path('continued-staged.sh'),replace_once(source,'umask 077','umask 022'))
    queue=Path('ecs_queue_continued.py').read_text()
    keep(Path('ecs_staged_queue.py'),replace_once(queue,'"continued.sh",tag,','"continued-staged.sh",tag,'))
    paths=['continuation.lock.json','ecs_staging.py','staging-receipt.json','harbor_staging_check.py',
           'continued.sh','continued-staged.sh','ecs_queue_continued.py','ecs_staged_queue.py']
    plan=pending_scope(doc)
    ranks=[j['rank'] for j in plan['jobs'] if j.get('order')]
    assert len(ranks)==49
    amendment=dict(sha256={f:checksum(Path(f)) for f in paths},ranks=ranks,phase="p1",
        changed="Harbor child process umask 022 in an enclosing private directory. Both arms. "
                "Original inputs, native adapters, verifier, scores, order, timeouts and quota unchanged.",
        previous="P0 and 16-vCPU trials retained with original mask. No re-execution or score replacement.")
    dst=Path('staging.lock.json')
    if not dst.exists():
        assert not any((Path('trials')/f'p1-{n:02d}-{arm}').exists()
                       for n in ranks for arm in ('morphz','codex'))
    keep(dst,json.dumps(amendment,indent=1,sort_keys=True)+'\n')
    print('verified staging lock',checksum(dst),flush=True)
    return plan


def main():
    os.umask(0o077)
    p=argparse.ArgumentParser()
    p.add_argument('--start-before')
    args=p.parse_args()
    if not args.start_before:
        lock()
        return
    with Path('queue.pid').open('a') as lease:
        fcntl.flock(lease,fcntl.LOCK_EX|fcntl.LOCK_NB)
        assert os.cpu_count()==8 and not Path("stop-sampler").exists()
        assert not Path("pause-p1").exists() and not subprocess.check_output(['docker','ps','-q']).strip()
        assert all(Path(f'trials/p1-{n}-{a}/result.json').exists()
                   for n in (53,61) for a in ('morphz','codex'))
        end=datetime.fromisoformat(args.start_before)
        assert end.tzinfo
        plan=lock()
        from ecs_staged_queue import run
        run(plan,end.timestamp())


if __name__=="__main__":
    main()
