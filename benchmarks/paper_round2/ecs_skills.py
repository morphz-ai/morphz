"""Admit the first agent executions after two pre-agent compatibility errors."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time

from ecs_resume import keep,replace_once
from ecs_queue import checksum
from ecs_staging import lock


def preflight():
    from paired_skills import Codex, Morphz, SKILL_SHA
    assert Codex.capabilities.skills and Morphz.capabilities.skills
    assert Codex.name()=='codex-native' and Morphz.name()=='morphz-native'
    plan=lock()
    job=next(j for j in plan['jobs'] if j['rank']==15)
    assert job['task']=='cumulative-layout-shift' and job['reserve'][0]==5
    source=Path('continued-staged.sh').read_text()
    keep(Path('continued-skills.sh'),replace_once(source,'paired_continuation:','paired_skills:'))
    proof={}
    for arm in job['order']:
        label='p1-15-'+arm.lower()
        t=Path('trials')/label
        r=json.loads((t/'result.json').read_text())
        fail=r['exception_info']
        assert fail['exception_type']=='ValueError' and 'does not support skills' in fail['exception_message']
        assert all(r[k] is None for k in ('agent_setup','agent_execution','verifier','verifier_result'))
        assert not (Path('receipts')/(label+'.jsonl')).exists()
        assert not (t/'agent/launch-check.json').exists()
        proof[label]=checksum(t/'result.json')
    doc=dict(rank=15,prior=proof,task=job['task'],order=job['order'],package=job['package'],
             instruction=job['instruction'],skill=SKILL_SHA,
             files={f:checksum(Path(f)) for f in ['staging.lock.json','paired_skills.py',
                  'ecs_skills.py','continued-skills.sh','paired_continuation.py']},
             policy='Both prior launches failed before agent setup. Register the supplied skill in both '
                    'native user discovery roots. First model attempt only. Same prompt, limits and verifier.')
    keep(Path('skills.lock.json'),json.dumps(doc,indent=1,sort_keys=True)+'\n')
    print('verified skill handoff',checksum(Path('skills.lock.json')),flush=True)
    return job


def run():
    assert os.cpu_count()==8
    with Path('queue.pid').open('a') as lease:
        fcntl.flock(lease,fcntl.LOCK_EX)
        assert Path('pause-p1').is_file()
        assert not subprocess.check_output(['docker','ps','-q']).strip()
        job=preflight()
        with Path("queue.jsonl").open('a',buffering=1) as out:
            for arm in job['order']:
                label='p1-15s-'+arm.lower()
                prev=Path("trials")/label
                assert not prev.exists()
                assert not (Path('receipts')/(label+'.jsonl')).exists()
                assert shutil.disk_usage('.').free>(20480+job['reserve'][2])*(1<<20)
                with socket.create_connection(('127.0.0.1',19837),timeout=3):
                    pass
                with (Path('logs')/label).open('x') as log:
                    out.write(json.dumps(dict(epoch=time.time(),event='start',label=label,reserve=job['reserve']))+'\n')
                    p=subprocess.run(['bash','continued-skills.sh',label,arm,job['task']],stdout=log,
                                     stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL)
                    out.write(json.dumps(dict(epoch=time.time(),event='end',label=label,rc=p.returncode))+'\n')
                assert (prev/'result.json').is_file() and (prev/'agent/skill.setup.json').is_file()


if __name__=='__main__':
    os.umask(0o077)
    if sys.argv[1:]==['--resume']:
        run()
    else:
        preflight()
