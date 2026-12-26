"""ECS-only, read-only cgroup v2 sampler. KiB host memory, bytes cgroup memory."""
import subprocess,json,time,shutil
from pathlib import Path
def numeric(path):
    if not path.exists():
        return None
    val=path.read_text().strip()
    return int(val) if val.isdigit() else val

def sample():
    mem=Path('/proc/meminfo').read_text().splitlines()
    row={'epoch':time.time(),'free':shutil.disk_usage('/opt').free,
         'available_kib':int(next(v.split()[1] for v in mem if v.startswith('MemAvailable:'))),
         'host':Path('/proc/stat').open().readline().split()[1:9], 'containers':[]}
    out=subprocess.check_output(['docker','ps','--no-trunc','--format','{{.ID}} {{.Names}}'],text=True)
    for value in out.splitlines():
        cid,name=value.split()
        cg=Path('/sys/fs/cgroup/system.slice/docker-'+cid+'.scope')
        try:
            row['containers'].append({'name':name,'id':cid[:12],
                'memory':numeric(cg/'memory.current'),'peak':numeric(cg/'memory.peak'),
                'memory_limit':numeric(cg/'memory.max'),'cpu_limit':numeric(cg/'cpu.max'),
                'cpu':dict((x.split()[0],int(x.split()[1])) for x in (cg/'cpu.stat').read_text().splitlines())})
        except OSError:
            row['containers'].append({'name':name,'id':cid[:12],'missing':True})
    return row

if __name__=='__main__':
    with open('resources.jsonl','a',buffering=1) as f:
        while not Path('stop-sampler').exists():
            try:
                f.write(json.dumps(sample())+'\n')
            except (OSError,subprocess.CalledProcessError) as err:
                f.write(json.dumps({'epoch':time.time(),'error':type(err).__name__})+'\n')
            time.sleep(15)
