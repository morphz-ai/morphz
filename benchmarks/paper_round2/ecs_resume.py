"""Derive the continuation from the original files. Never edit a running trial or its lock."""
from pathlib import Path
from datetime import datetime
import argparse
import fcntl
import json
import os
import subprocess

PARENT = 'b613e38c2a366233dda5a47799e9e2d91f0c15db'
REVISION = '35985f3ae5437c3440ca33c2b47466e063532300'
TREE = '3996d268f96903e1a7490d865590ed088ba676fe'
PILOTS = (1, 3, 7)


def replace_once(src, old, new):
    assert src.count(old) == 1, old
    return src.replace(old, new)


def keep(path, data):
    if path.exists():
        assert data == path.read_text(), path
    else:
        with path.open('x') as dst:
            dst.write(data)


def prepare():
    from ecs_queue import checksum, freeze
    from ecs_large import amendment as large
    from ecs_compose import amendment as compose

    doc = freeze()
    assert doc['commit'] == PARENT
    assert large()['rank'] == 53 and compose()['rank'] == 61
    for filename in ['pilot.sha256', 'amend/bin.sha256']:
        subprocess.run(['sha256sum', '--quiet', '-c', filename], check=True)
    version = subprocess.check_output(['amend/bin/morphz', 'version'], text=True).strip()
    assert version == f'morphz 0.1.5 (git {REVISION})'
    adapter = replace_once(Path('paired_agent.py').read_text(), PARENT, REVISION)
    adapter = replace_once(adapter, "local = ROOT/'bin'", "local = ROOT/'amend/bin'")
    keep(Path('paired_continuation.py'), adapter)
    wrapper = replace_once(Path('trial.sh').read_text(), 'paired_agent:', 'paired_continuation:')
    wrapper = replace_once(wrapper, 'sha256sum -c bin.sha256',
                            'sha256sum -c bin.sha256\nsha256sum -c amend/bin.sha256')
    keep(Path('continued.sh'), wrapper)
    for name in ('ecs_queue', 'ecs_compose'):
        variant = replace_once(Path(name + '.py').read_text(), '"trial.sh",tag,', '"continued.sh",tag,')
        keep(Path(name + '_continued.py'), variant)
    sources = ['paired.lock.json','large.lock.json','compose.lock.json','ecs_resume.py',
               'amend/changes.tgz','amend/bin/morphz','amend/bin.sha256','amend/build',
               'paired_continuation.py','continued.sh','ecs_queue_continued.py',
               'ecs_compose_continued.py','watcher-v2/morphz-harbor-wait']
    seen = [f'p0-{n:02d}-{a}' for n in PILOTS for a in ['morphz','codex']]
    for tag in seen:
        record = json.loads(Path('trials',tag,'result.json').read_text())
        assert not record['exception_info'] and record['reward_valid']
    lock = dict(parent=PARENT, commit=REVISION, tree=TREE, prior_formal_morphz=['p1-53-morphz'],
                prior_pilots=seen, prior_only=list(PILOTS), same_codex=doc['version'],
                model=doc['model'], effort=doc['effort'], phase='p1', formal_pairs=51,
                policy='Do not replay completed pilot pairs. Keep separate from formal results. '
                       'Retain the existing database migration trial and switch only for unstarted Morphz trials.',
                sha256={f:checksum(Path(f)) for f in sources})
    keep(Path('continuation.lock.json'),json.dumps(lock,indent=1,sort_keys=True)+'\n')
    print('verified continuation',checksum(Path('continuation.lock.json')),flush=True)
    return doc


def pending_scope(doc):
    return dict(doc, jobs=[j for j in doc['jobs'] if j['rank'] not in (*PILOTS, 53, 61)])


def main():
    os.umask(0o077)
    arg=argparse.ArgumentParser()
    arg.add_argument('--compose',action='store_true')
    arg.add_argument('--start-before')
    args=arg.parse_args()
    assert not (args.compose and args.start_before)
    if not (args.compose or args.start_before):
        prepare()
        return
    with Path('queue.pid').open('a') as lease:
        fcntl.flock(lease, fcntl.LOCK_EX|fcntl.LOCK_NB)
        assert not Path('pause-p1').exists()
        assert not Path('stop-sampler').exists()
        assert not subprocess.check_output(['docker','ps','-q']).strip()
        doc=prepare()
        if args.compose:
            from ecs_large import amendment as large, run_large
            from ecs_compose_continued import amendment, run_large as run_compose
            assert os.cpu_count()==16
            assert Path('trials/p1-53-morphz/result.json').is_file()
            run_large(large())
            run_compose(amendment())
        else:
            from ecs_queue_continued import run
            assert os.cpu_count()==8
            assert all(Path(f'trials/p1-{n}-{a}/result.json').exists()
                       for n in (53,61) for a in ('morphz','codex'))
            end=datetime.fromisoformat(args.start_before)
            assert end.tzinfo
            todo=pending_scope(doc)
            assert sum(bool(j.get('order')) for j in todo['jobs'])==49
            run(todo,end.timestamp())


if __name__=='__main__':
    main()
