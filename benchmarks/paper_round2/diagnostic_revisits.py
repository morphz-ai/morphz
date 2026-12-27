"""Verify exact recall source identities and overlap in returned file pages without exporting text."""
from collections import defaultdict
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import sys

from .trace_overlap import outputs, read_lines


def recall(db, text, sources, retired):
    try:
        obj = json.loads(text)
    except ValueError:
        return dict(verified=False)
    if not isinstance(obj,dict) or not re.fullmatch(r"@e[0-9]+", str(obj.get("event_id"))):
        return dict(verified=False)
    seq = int(obj["event_id"][2:])
    row = db.execute("SELECT id, topic FROM events WHERE rowid=?", (seq,)).fetchone()
    if not row or row[1] != obj.get("topic"):
        return dict(verified=False)
    event, topic = row
    ref = dict(sequence=seq, topic=topic if topic in ("chat/user_message","chat/tool_output") else "other",
               verified=False, retired_at=retired.get(event))
    page = obj.get("text")
    if not isinstance(page, str) or not page:
        return ref
    ref["chars"] = len(page)
    if event in sources:
        i, tool, original = sources[event]
        start = obj.get("offset")
        matches = (isinstance(start,int) and start >= 0 and len(original) == obj.get("total_chars")
                   and original[start:start+len(page)] == page)
        ref.update(source=i, tool=tool, verified=matches)
    return ref


def revisits(db, tools, retired):
    sources = {}
    history = defaultdict(list)
    matched = []
    calls = []
    for i, tool, event, text in tools:
        if tool == "recall":
            calls.append(dict(ordinal=i, **recall(db,text,sources,retired)))
        sources[event] = i,tool,text
        if tool != "read":
            continue
        try:
            keys = read_lines(text)
        except ValueError:
            continue
        count = size = 0
        earlier = set()
        for k in keys:
            prior = [(j,e) for j,e in history[k] if j<i]
            if prior and all(retired.get(e,float("inf")) < i for j,e in prior):
                earlier.update(j for j,e in prior)
                count += 1
                size += len(k[-1])
            history[k].append((i,event))
        if count:
            matched.append(dict(ordinal=i, lines=len(keys), repeated=count, repeated_chars=size,
                                previous=sorted(earlier)))
    return dict(recall=calls, pages=matched)


def collect(root, tag):
    path = root/"trials"/tag/"agent"/"morphz.db"
    with (root/"receipts"/(tag+".jsonl")).open() as src:
        rows = sorted(map(json.loads, src), key=lambda r:r["t"])
    with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro",uri=True)) as db:
        tools, retired = outputs(db,rows)
        return revisits(db,tools,retired)


if __name__ == "__main__":
    rank = int(sys.argv[1])
    assert rank in (11,18,13,17)
    hist = len(sys.argv) == 3 and sys.argv[2] == "historical"
    print(json.dumps(collect(Path("../run-b613") if hist else Path("."),
                            f"{'p1' if hist else 'd'}-{rank}-morphz"),separators=(",",":")))
