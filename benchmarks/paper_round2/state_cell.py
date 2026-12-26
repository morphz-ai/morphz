"""One held-out task at one frozen experience prefix, with an independent Runtime."""
from copy import deepcopy
from pathlib import Path
import sys, os, json, hashlib
from benchmarks.state_bench.v2 import run_public_systems_formal as runner
from benchmarks.state_bench.v2.morphz_train_snapshots import _write_isolated_config, PROFILE
from state_bench.protocol import EvaluationProtocol

MODEL = "gpt-6.3-astra"

def protocol():
    p = deepcopy(runner.load_default_protocol().data)
    p.update(protocol_id="morphz_round2_state_v081_astra_high_one", official_model=MODEL, num_runs=1)
    for role in ("simulator", "judge"):
        p[role].update(model=MODEL,reasoning_effort="high")
    return EvaluationProtocol(p)

def main():
    base, binary, snap, domain, idx, phase = sys.argv[1:]
    root = Path(base)
    root.mkdir(exist_ok=False, parents=True)
    p = protocol()
    cells = [c for c in runner._queue(p,1) if c["domain"] == domain]
    assert len(cells) == 50
    cell = cells[int(idx)]
    snapshot = Path(snap)/(domain+".sqlite")
    digest = hashlib.sha256(snapshot.read_bytes()).hexdigest()
    if Path(os.environ["MORPHZ_ME07_TASK_ROOT"]) != root/"scratch":
        raise RuntimeError("shared task path")
    _write_isolated_config(root/"settings", os.environ["OPENAI_BASE_URL"])
    os.environ.update(MORPHZ_ME07_PROFILE=PROFILE,MORPHZ_ME07_BINARY=binary,
                      MORPHZ_HOME=str(root/"settings"),MORPHZ_PROVIDER_API_KEY=os.environ["OPENAI_API_KEY"],
                      MORPHZ_ME07_SNAPSHOT_DIR=snap,MORPHZ_ME07_REPLY_TIMEOUT_SECONDS="600")
    runner._atomic_json(root/"trial.json", dict(cell=cell, phase=phase, snapshot=digest,
        protocol=p.data, binary_sha256=hashlib.sha256(Path(binary).read_bytes()).hexdigest()))
    result = runner._run_job(output=root,cell=cell,arm="morphz",protocol=p)
    assert digest == hashlib.sha256(snapshot.read_bytes()).hexdigest()
    print(result["integrity"],result["runner_result"].get("status"),flush=True)
    if not result.get("matched_custom_score"):
        raise SystemExit(2)

if __name__ == "__main__":
    main()
