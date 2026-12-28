"""Match closed-trial recalls to their sources and classify task wait intervals, without exporting content."""
from bisect import bisect_right
from contextlib import closing
from datetime import datetime
import json
from pathlib import Path
import re
import sqlite3
import sys

from .diagnostic_command_counts import command_groups
from .diagnostic_work import parsed
from .tool_inventory import indexed
from .trace_overlap import outputs
from .usage_events import signature


def background(db, rows):
    """Delivery control is an assistant decision and may have no physical job."""
    starts = [r["t"] for r in rows]
    wire = {signature(dict(digest=r["sha"])):i for i,r in enumerate(rows,1)}
    fields = "json_extract(payload,'$.model_attempt_id'),json_extract(payload,'$.cache_wire.request')"
    attempts = {a:wire[k] for a,k in indexed(db,"runtime/model_usage",fields)}
    assert sorted(attempts.values()) == list(range(1,len(rows)+1))
    typed = {}
    fields = "json_extract(payload,'$.model_attempt_id'),json_extract(payload,'$.tool_calls')"
    for a, raw in indexed(db,"chat/assistant_call",fields):
        for c in json.loads(raw or "[]"):
            key = (a,c["id"])
            assert key not in typed
            typed[key] = c["function"]["name"]
    selected = {}
    for raw, in indexed(db,"runtime/tool_calls_selected","payload"):
        u = json.loads(raw)
        for c in u["calls"]:
            key = (u["model_attempt_id"], c["id"])
            assert key not in selected
            selected[key] = c["name"]
    controls, jobs, pending = [], [], {}
    unlinked = missing = 0
    for stamp, payload in indexed(db,"chat/tool_output","timestamp,payload"):
        u = json.loads(payload)
        a = u.get("model_attempt_id")
        if not a:
            task = u.get("task_id")
            if task in pending:
                t = datetime.fromisoformat(stamp.replace("Z","+00:00")).timestamp()
                pending.pop(task)["completion"] = bisect_right(starts,t)
            else:
                unlinked += 1
            continue
        key = (a,u["tool_call_id"])
        name = selected.pop(key)
        if key in typed:
            assert name == typed.pop(key)
        else:
            missing += 1
        if name == "exec":
            out = parsed(u["text"])
            if out.get("task_status")=="running" and out.get("completion_pending") is True:
                entry = dict(ordinal=attempts[a],completion=None)
                assert out["task_id"] not in pending
                pending[out["task_id"]] = entry
                jobs.append(entry)
    assert not selected
    for (a,_), name in typed.items():
        assert name in ("no_reply","deliver_message")
        controls.append(dict(ordinal=attempts[a], decision=name))
    return dict(jobs=jobs, pending=len(pending), unlinked=unlinked, missing=missing, controls=controls)


def recalled(db, events, retired):
    sources = {}
    groups = {}
    prior_slices = {}
    positions = {}
    records = []
    for i, tool, event, text in events:
        if tool == "recall":
            obj = parsed(text)
            call = dict(ordinal=i, kind="other", verified=False)
            records.append(call)
            if re.fullmatch(r"@e\d+", str(obj.get("event_id"))):
                lookup = db.execute("SELECT id, topic FROM events WHERE rowid=?",
                                    (int(obj["event_id"][2:]),)).fetchone()
                if lookup and lookup[1] == obj.get("topic") and obj.get("document_id", lookup[0]) == lookup[0]:
                    sid, topic = lookup
                    prior = sources.get(sid)
                    call.update(group=groups.setdefault(sid, len(groups)+1),
                                kind="instruction" if topic=="chat/user_message" else "event",
                                retired_before=retired.get(sid, float("inf")) < i,
                                source=prior[0] if prior else None, source_tool=prior[1] if prior else None)
                    if obj.get("context_delivery") == "event-search":
                        pages = obj.get("matches", [])
                        assert obj["returned"] == len(pages)
                        call.update(matches=len(pages), mode="search")
                        slices = [(p["preview_offset"], p["preview"]) for p in pages]
                        seen = positions.setdefault(sid, set())
                        spans = {(p["offset"], p["end_offset"]) for p in pages}
                        call["repeat_match_positions"] = len(seen & spans)
                        seen.update(spans)
                    else:
                        call.update(mode="direct")
                        slices = [(obj.get("offset"), obj.get("text"))]
                    call["verified"] = bool(prior and slices and all(
                        type(start) is int and start >= 0 and isinstance(page,str) and page and
                        prior[2][start:start+len(page)] == page for start,page in slices))
                    earlier = prior_slices.setdefault(sid, [])
                    valid = [(s,t) for s,t in slices if type(s) is int and isinstance(t,str) and t]
                    call["fully_covered_by_prior_recall"] = bool(valid and len(valid) == len(slices) and all(
                        any(lo <= s and old[s-lo:s-lo+len(t)] == t for lo,old in earlier) for s,t in valid))
                    earlier.extend(valid)
        sources[event] = (i, tool, text)
    return records


def patterns(tag):
    assert re.fullmatch(r"(p1|fix1)-[0-9]{2}-morphz", tag)
    root = Path("trials")/tag
    assert (root/"result.json").is_file()
    with (Path("receipts")/(tag+".jsonl")).open() as f:
        rows = sorted((x for x in map(json.loads, f) if not x.get("health_probe") and
                       (x.get("usage") or {}).get("input_tokens") is not None), key=lambda r:r["t"])
    with closing(sqlite3.connect((root/"agent/morphz.db").resolve().as_uri()+"?mode=ro",uri=True)) as db:
        db.execute("pragma query_only=1")
        events, retired = outputs(db,rows)
        calls = recalled(db,events,retired)
        work = background(db,rows)
        groups = command_groups(db,rows)
    return dict(recall=calls, commands=groups, count=len(rows), **work)


if __name__ == "__main__":
    print(json.dumps(patterns(sys.argv[1])))
