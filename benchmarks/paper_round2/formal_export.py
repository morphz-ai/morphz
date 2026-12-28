"""Emit only deidentified terminal records for the locked continuation."""
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

from .diagnostic_continuation import assistant_counts
from .diagnostic_export import report
from .diagnostic_finish import terminal
from .ecs_export import read, sha


def export(label):
    plan=read(Path("frozen.json"))
    prefix=plan["labels"]
    if prefix not in ("p1","fix1"):
        raise ValueError("unexpected measurement group")
    jobs={f"{prefix}-{j['rank']:02d}-{arm.lower()}":j for j in plan["jobs"] for arm in j["order"]
          if arm.lower() in plan["live_arms"]}
    if label not in jobs:
        raise ValueError("outside the continuation plan")
    data=terminal(label)
    root=Path("trials")/label
    for key in ("verifier/reward.json","verifier/trace_summary.json"):
        data["sha256"][key]=sha(root/key)
    if data["sha256"]["verifier/reward.json"]:
        value=read(root/"verifier/reward.json").get("reward")
        if type(value) in (int,float):
            data["reward_file"]=value
    if data["sha256"]["verifier/trace_summary.json"]:
        detail=read(root/"verifier/trace_summary.json")
        data["traces"]={k:detail[k] for k in ("passed_traces","total_traces") if type(detail.get(k))==int}
    data.update(rank=jobs[label]["rank"],source_instruction=sha(
        Path("tasks")/jobs[label]["task"]/"instruction.md"))
    path=root/"agent/morphz.db"
    if not label.endswith("-morphz") or not path.is_file():
        return data
    receipts=[r for r in data.get("receipts",[]) if not r["health_probe"] and r["input"] is not None]
    with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro",uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        data["continuation"]=assistant_counts(db)
        if prefix=="fix1":
            from .tool_inventory import indexed
            media={}
            for a,c,b in indexed(db,"runtime/model_attempt_state",
                    "json_extract(payload,'$.model_attempt_id'),"
                    "json_extract(payload,'$.model_input_attachment_count'),"
                    "json_extract(payload,'$.model_input_total_bytes')"):
                if a and c is not None:
                    assert a not in media or media[a]==(c,b)
                    media[a]=(c,b)
            from .usage_events import signature
            lookup={signature({"digest":r["sha"]}):i for i,r in enumerate(receipts,1)}
            timeline=[]
            for a,key,view in indexed(db,"runtime/model_usage",
                    "json_extract(payload,'$.model_attempt_id'),"
                    "json_extract(payload,'$.cache_wire.request'),"
                    "json_extract(payload,'$.context_shadow.view')"):
                c,b=media.get(a,(None,None))
                obj=json.loads(view or "{}")
                timeline.append(dict(ordinal=lookup.get(key),attachments=c,attachment_bytes=b,
                                     delta_reason=obj.get("delta_reason"),new_seed=obj.get("new_seed")))
            data["media"]=sorted(timeline,key=lambda v:v["ordinal"] or 0)
        try:
            events=report(db,receipts)
        except (KeyError,ValueError,IndexError,TypeError) as err:
            data["partial_events"]=type(err).__name__
            return data
    req=events["requests"]
    data["events"]=dict(count=len(req),retired=events["retired"],
        reads=events["reads"],commands=events["commands"],
        selected=dict(Counter(c["name"] for r in req for c in r["selected"])),
        delta=dict(Counter(r["view"]["delta_reason"] or "unknown" for r in req)),
        maintenance=[r["ordinal"] for r in req if r["view"].get("maintenance_assignment")],
        retire_at=[r["ordinal"] for r in req if any(item.get("operations",{}).get("retire")
            for item in r.get("results",[]))],
        verified=all(r["digest"]==s["sha"] and
            all(r["usage"][a]==s[b] for a,b in (("input_tokens","input"),
                ("cached_input_tokens","cached"),("output_tokens","output")))
            for r,s in zip(req,receipts,strict=True)))
    return data


if __name__=="__main__":
    print(json.dumps(export(sys.argv[1]),separators=(",",":")))
