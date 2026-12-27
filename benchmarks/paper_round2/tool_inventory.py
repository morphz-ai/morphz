"""Reconcile the 22 completed continuation pairs. Read names and counts only."""
from collections import Counter
from contextlib import closing
from pathlib import Path
import json
import re
import sqlite3
import sys


def indexed(db, topic, expr):
    after = 0
    while True:
        batch = db.execute(f"""SELECT rowid, {expr} FROM events INDEXED BY idx_events_topic
            WHERE topic = ? AND rowid > ? ORDER BY rowid LIMIT 16""", (topic, after)).fetchall()
        if not batch:
            return
        for after, *values in batch:
            yield values


def inventory(ranks):
    assert len(set(ranks)) == len(ranks) == 22
    assert not set(ranks).intersection({1, 3, 7, 15, 53})
    out = {}
    names = None
    for n in ranks:
        tag = f"p1-{n:02d}-morphz"
        root = Path("trials") / tag
        assert (root/"result.json").is_file()
        assert "35985f3ae5437c3440ca33c2b47466e063532300" in (root/"agent/launch-check.json").read_text()
        with (root/"agent/morphz.stderr.log").open(errors="replace") as src:
            line = next(x for x in src.read(512 * 1024).splitlines() if "app.tools.registered" in x)
        found = sorted(re.sub(r"\x1b\[[0-9;]+m", "", line).split("tools=")[-1].strip().split(", "))
        assert len(set(found)) == len(found) == 45 and all(re.fullmatch(r"[a-z0-9_]+", x) for x in found)
        if names is None:
            names = found
        assert names == found
        shapes = Counter()
        chosen = Counter()
        path = (root/"agent/morphz.db").resolve()
        with closing(sqlite3.connect(path.as_uri()+"?mode=ro",uri=True)) as db:
            for view, count in indexed(db, "runtime/model_attempt_state",
                    "json_extract(payload,'$.tool_view'), json_extract(payload,'$.tool_count')"):
                if count is not None:
                    shapes[f"{view}/{count}"] += 1
            for (calls,) in indexed(db, "runtime/tool_calls_selected",
                    """(SELECT json_group_array(json_extract(value,'$.name'))
                          FROM json_each(events.payload,'$.calls'))"""):
                for x in json.loads(calls):
                    assert x in found or x in ("request_user_input","no_reply")
                    chosen[x] += 1
        wire = Counter()
        with (Path("receipts") / (tag+".jsonl")).open() as src:
            for line in src:
                kinds = json.loads(line)["tools"]
                assert all(t == "function" for t in kinds)
                wire[len(kinds)] += 1
        assert shapes == {"full/47":wire[47]} and len(wire)==1
        out[n] = dict(full_view=shapes["full/47"], wire_47=wire[47], selected=dict(sorted(chosen.items())))
    totals=Counter()
    for task in out.values():
        totals.update(task["selected"])
    return dict(registry=names, requests=sum(t["wire_47"] for t in out.values()), tasks=out,
                selected=dict(sorted(totals.items())))


if __name__ == "__main__":
    print(json.dumps(inventory(list(map(int,sys.argv[1:]))),indent=1))
