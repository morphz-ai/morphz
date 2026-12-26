import os,sys,shutil
from pathlib import Path
from benchmarks.state_bench.v2.morphz_train_snapshots import _write_isolated_config,MODEL,PROFILE
m=Path(sys.argv[1])
run=sys.argv[2]
wd=Path(os.environ['TMPDIR'])/(run+'-fixture')
wd.mkdir(mode=0o700)
root=wd/'morphz-home'
_write_isolated_config(root,os.environ['OPENAI_BASE_URL'])
profile="roadshow-demo-001"
shutil.copyfile(root/'profiles'/(PROFILE+'.toml'),root/'profiles'/(profile+'.toml'))
assert MODEL=='gpt-6.3-astra'
os.chdir(wd)
os.environ.update(MORPHZ_HOME=str(root),MORPHZ_PROVIDER_API_KEY=os.environ['OPENAI_API_KEY'],
    MORPHZ_EVAL_MODEL=MODEL,MORPHZ_EVAL_PHYSICAL_MODEL=MODEL,MORPHZ_EVAL_PROVIDER='custom',
    MORPHZ_EVAL_PROTOCOL='openai-responses',MORPHZ_EVAL_PROFILE=profile,MORPHZ_EVAL_REASONING='high')
program=str(m/'real06-v2-eval')
os.execve(program,[program,'real-pilot',str(m/run),str(m/'morphz')],os.environ)
