"""Reconcile each frozen experience prefix with task order, training usage and ContextDB state."""
from __future__ import annotations
import hashlib
from pathlib import Path
import sqlite3
import sys

from benchmarks.paper_round2.reconcile_live import DOMAINS,SIZES,read,lines,save,total,fingerprint


def context(path,domain):
    cid=f"me07-{domain}-context"
    assert not Path(str(path)+"-wal").exists()
    db=sqlite3.connect(path.resolve().as_uri()+"?mode=ro&immutable=1",uri=True)
    try:
        h=db.execute("SELECT revision,state_hash,head_event_id FROM contextdb_runtime_heads WHERE context_id=?",(cid,)).fetchone()
        r=db.execute("SELECT c.revision,c.root_hash,n.subtree_hash FROM contextdb_contexts c JOIN contextdb_nodes n "
                    "ON c.context_id=n.context_id AND c.root_node_id=n.node_id WHERE c.context_id=?",(cid,)).fetchone()
        count=db.execute("SELECT COUNT(*) FROM events WHERE context_id=? AND topic='chat/context_tx_committed'",(cid,)).fetchone()[0]
        assert h and r and r[1] and r[1]==r[2] and h[1]
        return dict(head_revision=h[0],head_hash=h[1],head_event_id=h[2],root_revision=r[0],root_hash=r[1],
                    context_tx_commits=count)
    finally:
        db.close()


def proof(m,sources,plan):
    assert fingerprint(plan)=="2630caa39e2b4fa348744377c78281629b40794749fd9a902e8d0fed0f4d41ba"
    index=read(plan)
    out={}
    for d in DOMAINS:
        result=m/"train1"/d/(d+"-morphz-training-receipt.json")
        training=read(result)
        assert training["passed"] and len(training["checks"])==9 and all(training["checks"].values())
        assert training["episode_count"]==100
        wire=sorted([x for x in lines(m/("me07-train1-"+d+"-wire.jsonl"))if x["phase"]=="end"],key=lambda x:x["ordinal"])
        assert training["episodes"]==list(lines(m/"train1"/d/"progress.jsonl"))
        for i,(record,entry,usage) in enumerate(zip(training["episodes"],index["domains"][d],wire,strict=True),1):
            assert record["index"]==i==record["context_tx_commits"] and record["transaction_committed"]
            assert record["usage"]["model_calls"]==1 and usage["ordinal"]==i
            content=(sources/entry["path"]).read_bytes()
            assert hashlib.sha1(b"blob "+str(len(content)).encode()+b"\0"+content).hexdigest()==entry["git_blob"]
            assert hashlib.sha256(content).hexdigest()==record["source_sha256"]
            for k in ["input","output","reasoning"]:
                assert record["usage"][k+"_tokens"]==usage[k],(d,i,k)
        out[d]=dict(episodes=len(wire),checks=training["checks"],receipt=fingerprint(result),prefixes={})
        logfile=(m/f"me07-train1-{d}.log").read_text().splitlines()
        for n in SIZES:
            snap=m/"train1/snap"/str(n)/(d+".sqlite")
            expected=[l.split()[2] for l in logfile if l.startswith(f"freeze {n} ")]
            assert [fingerprint(snap)]==expected
            live=context(snap,d)
            assert live["head_revision"]==live["context_tx_commits"]==n
            if n==100:
                assert live==training["primary_state"]==training["reload_state"]
            out[d]["prefixes"][n]=dict(snapshot=expected[0],revision=n,root_hash=live["root_hash"],
                                            cumulative_training_usage=total(wire[:n]) if n else {"requests":0,"weighted":0})
    return out


if __name__=="__main__":
    m,up,doc=map(Path,sys.argv[1:])
    evidence=proof(m,up,doc/"state.training-order.json")
    save(doc/"training.json",evidence)
    print("order, usage, snapshots and reloads verified",sum(e["episodes"] for e in evidence.values()))
