"""Offline mode check. No task data, network, verifier or model calls."""
import json
import os
from pathlib import Path
import pwd
import subprocess
import sys
from tempfile import TemporaryDirectory


def measure(root,mask,uid,gid):
    from harbor.environments.tar_transfer import copy_via_tar
    target=root/f"copy-{mask:o}"
    previous=os.umask(mask)
    try:
        assert not copy_via_tar(root/'src',target)
    finally:
        os.umask(previous)
    folder=target/'src'/'worker'
    file=folder/'requirements.txt'
    proc=subprocess.run(['/usr/bin/test','-r','worker/requirements.txt'],cwd=folder.parent,
                        user=uid,group=gid,extra_groups=[],env={},stdin=subprocess.DEVNULL)
    assert proc.returncode in (0,1)
    return dict(umask=oct(mask),worker_directory=oct(folder.stat().st_mode&0o777),
                file=oct(file.stat().st_mode&0o777),readable=proc.returncode==0)


def probe():
    account=pwd.getpwnam('nobody')
    assert account.pw_uid!=0 and os.getuid()==0
    with TemporaryDirectory(dir='.') as tmp:
        root=Path(tmp)
        assert root.stat().st_mode&0o077==0
        (root/'src'/'worker').mkdir(parents=True)
        (root/'src').chmod(0o755)
        (root/'src'/'worker').chmod(0o755)
        f=root/'src'/'worker'/'requirements.txt'
        f.write_text('# empty fixture\n')
        f.chmod(0o644)
        result=[measure(root,mask,account.pw_uid,account.pw_gid) for mask in (0o077,0o022)]
        print(json.dumps(result,indent=1))
        assert [r['readable'] for r in result]==[False,True]


if __name__=='__main__':
    probe()
