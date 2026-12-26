"""Run the original checker only on retained results whose verification stopped on EACCES.

This is a post-hoc diagnostic, never a replacement score. No agent run, model,
hub source, regenerated submission or change to the checker or submitted files.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time

SENTINEL="Permission denied: '/app/src/worker/requirements.txt'"


def sha(file):
    h=hashlib.sha256()
    with file.open("rb") as f:
        for chunk in iter(lambda:f.read(1<<20),b''):
            h.update(chunk)
    return h.hexdigest()


def basis(root):
    p=['result.json','agent/launch-check.json','verifier/reward.txt','verifier/test-stdout.txt']
    for f in sorted((root/'artifacts').rglob('*')):
        assert not f.is_symlink()
        if f.is_file():
            p.append(f.relative_to(root).as_posix())
    return {f:sha(root/f) for f in p}


def diagnostic(arm):
    tag='p1-61-'+arm
    src=Path('trials')/tag
    assert not src.is_symlink()
    raw=json.loads((src/'result.json').read_text())
    log=(src/'verifier/test-stdout.txt').read_text()
    if SENTINEL not in log:
        print('skip: did not encounter this staging failure',tag,flush=True)
        return
    assert raw['reward_valid'] and raw['verifier_result']['rewards']['reward']==0
    assert (src/'artifacts/tmp/kafka-snapshot.tgz').is_file()
    name='diag-61-'+arm
    target=Path('diagnostics')/name
    receipt=Path('diagnostics')/(name+'.json')
    if receipt.exists():
        saved=json.loads(receipt.read_text())
        assert saved['source']==basis(src) and saved['result']==sha(target/'result.json')
        print('already recorded',name)
        return
    assert not target.exists()
    original=basis(src)
    assert not subprocess.check_output(['docker','ps','-q']).strip()
    start=time.time()
    with (Path('diagnostics')/(name+'.log')).open('x') as fd:
        p=subprocess.run(['harbor','trials','regrade',str(src.resolve()),
                          '--task-path',str(Path('tasks/payments-pipeline-fix').resolve()),
                          '--env','docker','--trial-name',name,
                          '--trials-dir',str(Path('diagnostics').resolve())],
                         stdout=fd,stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL,
                         umask=0o022,env={**os.environ,'HARBOR_DISABLE_TELEMETRY':'1','DO_NOT_TRACK':'1'})
    assert original==basis(src)
    assert p.returncode==0, (tag,p.returncode)
    after=json.loads((target/'result.json').read_text())
    assert after['task_checksum']==raw['task_checksum']
    details=(target/'verifier/test-stdout.txt').read_text()
    assert SENTINEL not in details
    record=dict(arm=arm,source=original,result=sha(target/'result.json'),task=after['task_checksum'],
                evidence=sha(target/'verifier/test-stdout.txt'),cpu=os.cpu_count(),
                elapsed=time.time()-start,raw_reward=raw['verifier_result']['rewards']['reward'],
                separate_reward=(after.get('verifier_result') or {}).get('rewards'),
                error=(after.get('exception_info') or {}).get('exception_type'),valid=after['reward_valid'])
    with receipt.open('x') as fd:
        json.dump(record,fd,indent=1)
    print(name,record['elapsed'],record['separate_reward'],record['valid'],record['error'],flush=True)


if __name__=='__main__':
    from ecs_compose import amendment
    os.umask(0o077)
    assert os.cpu_count()==8
    assert amendment()['rank']==61
    Path('diagnostics').mkdir(mode=0o700,exist_ok=True)
    assert Path('diagnostics').stat().st_mode&0o077==0
    with Path('queue.pid').open('a') as lease:
        fcntl.flock(lease,fcntl.LOCK_EX|fcntl.LOCK_NB)
        for arm in ('morphz','codex'):
            diagnostic(arm)
