"""Read a frozen interrupted run. Never create a terminal score or synthesize completion."""
from pathlib import Path
import hashlib
import json
import sys


def snapshot(n=17):
    from .diagnostic_export import trial
    from .diagnostic_prefix import export
    from .diagnostic_maintenance import audit
    from .diagnostic_revisits import collect
    assert n in (17,18)
    tag = f"d-{n}-morphz"
    root = Path(".")
    assert (root/"forensic"/(tag+".jsonl")).exists()
    assert not (root/"trials"/tag/"result.json").exists()
    def sha(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()
    files = ("agent/launch-check.json","agent/r2.toml","agent/instruction.md")
    info = dict(manifest=sha(root/"snapshot.sha256"),
                files={key:sha(root/"trials"/tag/key) for key in files})
    source = root/"forensic"/(tag+".jsonl")
    info["sha"] = sha(source)
    with source.open() as src:
        rows = sorted(map(json.loads,src),key=lambda r:r["t"])
    info["attempts"] = [dict(sha=r["sha"],t=r["t"],elapsed=r["elapsed"],status=r["status"],
                            usage=bool(r.get("usage")), response=bool(r.get("id")),
                            model_matches=r["model"]=="gpt-6.3-astra", high=r["effort"]=="high",
                            tool_count=len(r["tools"])) for r in rows]
    info.update(events=trial(n),prefix=export(root,tag),transactions=audit(root,tag),
                revisits=collect(root,tag))
    if n==18:
        from contextlib import closing
        import sqlite3
        from .diagnostic_work import analyze
        from .diagnostic_continuation import assistant_counts
        forwarded = [r for r in rows if r.get("usage")]
        with (root/"receipts"/(tag+".jsonl")).open() as f:
            assert forwarded==sorted(map(json.loads,f),key=lambda r:r["t"])
        for r,record in zip(rows,info["attempts"]):
            u = r.get("usage")
            if u:
                record.update(input=u["input_tokens"],cached=u["input_tokens_details"]["cached_tokens"],
                              output=u["output_tokens"],reasoning=u["output_tokens_details"]["reasoning_tokens"])
        db_path = root/"trials"/tag/"agent/morphz.db"
        with closing(sqlite3.connect(db_path.resolve().as_uri()+"?mode=ro",uri=True)) as db:
            db.execute("PRAGMA query_only=1")
            info.update(work=analyze(db,forwarded),continuation=assistant_counts(db))
    return info


def reconcile(root,docs):
    from .diagnostic_compare import series, inspect
    from .reconcile_live import lines, read, save
    from .usage_events import signature
    lock = read(docs/"diagnostic-eaa2.lock.json")
    capture = read(root/"interrupted-evidence-17.json")
    case = next(x for x in lock["cases"] if x["rank"]==17)
    assert case["instruction"] == capture["files"]["agent/instruction.md"]
    trial = "d-17-morphz"
    wire = [t for t in lines(root/"wire.jsonl") if t["trial"] == trial]
    starts = [w for w in wire if w["phase"]=="start"]
    ends = {w["request"]:w for w in wire if w["phase"]=="end"}
    shapes = [s for s in lines(root/"messages.jsonl") if s["trial"]==trial]
    forwarded = [t for t in capture["attempts"] if t["usage"]]
    blocked = [t for t in capture["attempts"] if not t["usage"]]
    assert len(forwarded) == len(starts) == len(ends) == len(shapes) == 37
    assert [t["status"] for t in blocked] == [429]+[400]*9
    assert all(not r["response"] for r in blocked)
    assert not {t["sha"] for t in blocked}.intersection(w["digest"] for w in wire)
    rows = []
    for i,(start,s,event) in enumerate(zip(starts,shapes,forwarded),1):
        w = ends[start["request"]]
        assert w["digest"] == start["digest"] == s["digest"] == event["sha"]
        assert event["status"] == w["http"] == 200 and s["expected_profile"]
        assert w["model"] == lock["model"] and w["effort"] == lock["effort"]
        rows.append(dict(ordinal=i,key=signature(w),digest=w["digest"],started=w["started"],
                         elapsed=w["elapsed"],input=w["input"],cached=w["cached"],output=w["output"],
                         retained=s["retained"],previous_count=s["previous_count"],
                         changed_at=s["first_changed_index"]))
    assert min(t["t"] for t in blocked)>rows[-1]["started"]+rows[-1]["elapsed"]
    outcome = dict(rank=17, trial=trial, commit=lock["commit"], state="interrupted",
                   reward=None, checks=None, reward_valid=False, in_flight=0, verifier_run=False,
                   closed_after=37, local_rejections={"429":1,"400":9}, sha=capture["sha"],
                   last_return=rows[-1]["started"]+rows[-1]["elapsed"], **series(rows))
    outcome["evidence"] = inspect(rows,capture["events"],capture["prefix"],
                                  capture["transactions"],capture["revisits"],shapes)
    save(root/"interrupted-joined-17.jsonl",rows,jsonl=True)
    save(root/"interrupted-17.json",outcome)
    return outcome


if __name__ == "__main__":
    if len(sys.argv) == 1:
        print(json.dumps(snapshot(),separators=(",",":")))
    else:
        result = reconcile(Path(sys.argv[1]),Path(sys.argv[2]))
        print(result["state"], result["full"], result["ex_first"])
