"""Export per-trial evidence for private storage, with file and snapshot cross-checks."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import sys

TRIAL=r'(?:(?:p[01]-\d\d|p1-15s)-(?:morphz|codex)|smoke-\d+-(?:morphz|codex))'
FIELDS=('result.json','agent/launch-check.json','agent/exit.json','agent/skill.setup.json','verifier/ctrf.json',
        'verifier/test-stdout.txt','verifier/reward.txt','verifier/reward-details.json')
LIMIT=8<<20


def paths(tag):
    assert re.fullmatch(TRIAL,tag)
    return [f'trials/{tag}/{part}' for part in FIELDS]+[f'receipts/{tag}.jsonl']


def export():
    for result in sorted(Path('trials').glob('*/result.json')):
        label=result.parent.name
        if not re.fullmatch(TRIAL,label):
            continue
        for name in paths(label):
            p=Path(name)
            if not p.is_file() or p.resolve()!=p.absolute():
                continue
            if p.stat().st_size>LIMIT:
                print(json.dumps([label,name,None,None]))
                continue
            with p.open('rb') as fd:
                data=fd.read(LIMIT+1)
            assert len(data)<=LIMIT
            print(json.dumps([label,name,hashlib.sha256(data).hexdigest(),base64.b64encode(data).decode()]))


def ingest(m):
    root=m/'analysis'/'harbor-evidence'
    index={}
    skip=[]
    for row in sys.stdin:
        label,name,sha,body=json.loads(row)
        assert name in paths(label) and name not in index
        if sha is None:
            skip.append(name)
            continue
        data=base64.b64decode(body,validate=True)
        assert len(data)<=LIMIT and sha==hashlib.sha256(data).hexdigest()
        p=root/name
        p.parent.mkdir(exist_ok=True,parents=True)
        if p.exists():
            assert p.read_bytes()==data,name
        else:
            with p.open('xb') as target:
                target.write(data)
        index[name]=sha
    snapshot=json.loads((m/'analysis/ecs.json').read_text())
    count=0
    for label,r in snapshot['trials'].items():
        if not r['finished']:
            continue
        count+=1
        assert index[f'trials/{label}/result.json']==r['result']
        for field,h in r['evidence'].items():
            name=f'trials/{label}/{field}'
            if h and field in FIELDS and name not in skip:
                assert index.get(name)==h,name
        if r.get('wire_count'):
            assert f'receipts/{label}.jsonl' in index
    temp=root/'manifest.tmp'
    temp.write_text(json.dumps({'sha256':index,'oversize':skip},sort_keys=True,indent=1)+'\n')
    temp.replace(root/'manifest.json')
    print('verified finished trials',count,'local files',len(index),'oversize',len(skip))


if __name__=='__main__':
    os.umask(0o077)
    if sys.argv[1:]==['--export']:
        export()
    else:
        ingest(Path(sys.argv[1]))
