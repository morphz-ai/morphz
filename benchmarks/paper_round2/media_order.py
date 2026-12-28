"""Compare call order with image result order. Only counts, statuses and request ordinals leave the node."""
from collections import defaultdict
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

if __package__:
    from .tool_inventory import indexed
    from .usage_events import signature
else:
    from export2.tool_inventory import indexed
    from export2.usage_events import signature


def order_evidence(db,receipts):
    positions={signature({"digest":r["sha"]}):i for i,r in enumerate(receipts,1)}
    if len(positions) != len(receipts):
        raise ValueError("ambiguous request signature in image timeline")
    sources={}
    for a,k in indexed(db,"runtime/model_usage","json_extract(payload,'$.model_attempt_id'),"
                       "json_extract(payload,'$.cache_wire.request')"):
        sources[a]=positions[k]
    order={}
    for a,calls in indexed(db,"chat/assistant_call","json_extract(payload,'$.model_attempt_id'),"
                           "json_extract(payload,'$.tool_calls')"):
        order[a]={x["id"]:i for i,x in enumerate(json.loads(calls or "[]"))}
    returned=defaultdict(list)
    for a,cid,media in indexed(db,"chat/tool_output","json_extract(payload,'$.model_attempt_id'),"
                               "json_extract(payload,'$.tool_call_id'),json_extract(payload,'$.model_attachments')"):
        images=sum(m.get("media_type","").startswith("image/") for m in json.loads(media or "[]"))
        if images and a in sources:
            returned[sources[a]].append((order[a][cid],images))
    timeline={}
    for a,state,c,b,reason,new,budget in indexed(db,"runtime/model_attempt_state",
            ",".join(f"json_extract(payload,'$.{path}')" for path in (
            "model_attempt_id","state","model_input_attachment_count","model_input_total_bytes",
            "context_shadow.view.delta_reason","context_shadow.view.new_seed","context_shadow.view.final_budget"))):
        if a is not None and c is not None:
            timeline[a]=(state,c,b,reason,new,budget)
    steps=[]
    for a,(state,c,b,reason,new,budget) in timeline.items():
        i=sources.get(a)
        if i is None:
            if state!="streaming":
                continue
            i=len(sources)+1
        images=returned[i]
        steps.append(dict(ordinal=i,attachments=c,attachment_bytes=b,delta_reason=reason,
                          new_seed=bool(new) if new is not None else None,final_budget=budget,
                          image_returns=len(images),images=sum(n for _,n in images),
                          inverted=images!=sorted(images),settled=a in sources))
    if len({s["ordinal"] for s in steps}) != len(steps):
        raise ValueError("ambiguous model attempt in image timeline")
    return sorted(steps,key=lambda t:t["ordinal"])


def media_case(rank,initial):
    assert rank in (24,38,39)
    tag=f"{'p1' if initial else 'fix1'}-{rank}-morphz"
    if initial:
        db=Path("anomaly-v2" if rank == 39 else "anomaly-v1")/str(rank)/"morphz.db"
    else:
        assert (Path("trials")/tag/"result.json").is_file()
        db=Path("trials")/tag/"agent/morphz.db"
    with (Path("receipts")/(tag+".jsonl")).open() as file:
        rows=sorted((r for r in map(json.loads,file) if not r.get("health_probe")),key=lambda r:r["t"])
    with closing(sqlite3.connect(db.resolve().as_uri()+"?mode=ro",uri=True)) as conn:
        conn.execute("PRAGMA query_only=ON")
        return order_evidence(conn,rows)


if __name__=="__main__":
    assert sys.argv[1] in ("initial","repair")
    print(json.dumps(media_case(int(sys.argv[2]),sys.argv[1]=="initial")))
