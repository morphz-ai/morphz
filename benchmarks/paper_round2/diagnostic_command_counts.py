"""Offline command categories for a finished release trial. No command text leaves the node."""
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import sys

from .diagnostic_continuation import assistant_counts
from .diagnostic_work import analyze, execution, parsed
from .tool_inventory import indexed
from .usage_events import signature


def classify(command):
    tags = execution(json.dumps({"command":command}), {})["flags"]
    if re.search(r"\b(?:pytest|unittest)\s+(?:--version|--help)\b", command):
        tags = [tag for tag in tags if tag != "suite"]
        tags.append("version_probe")
    if re.search(r"\b(?:sleep|wait)\b|time\.sleep\s*\(", command):
        tags.append("wait_reference")
    if re.search(r"\b(?:ps|pgrep|pidof|jobs|tail|top|htop)\b|kill\s+-0\b|/proc/\d+", command):
        tags.append("process_or_tail")
    if re.search(r"(?:\b(?:progress|monitor|checkpoint|latest|status|metrics)\b|\.log\b)",command,re.I):
        tags.append("status_reference")
    return tags


def command_groups(db,receipts):
    order = {signature({"digest":r["sha"]}):i for i,r in enumerate(receipts,1)}
    fields = "json_extract(payload,'$.model_attempt_id'),json_extract(payload,'$.cache_wire.request')"
    attempts = {a:order[k] for a,k in indexed(db,"runtime/model_usage",fields)}
    assert sorted(attempts.values())==list(range(1,len(receipts)+1))
    commands,groups = [],{}
    fields = "json_extract(payload,'$.model_attempt_id'),json_extract(payload,'$.tool_calls')"
    for attempt,calls in indexed(db,"chat/assistant_call",fields):
        for call in json.loads(calls or "[]"):
            fn = call["function"]
            if fn["name"]!="exec":
                continue
            command = parsed(fn["arguments"]).get("command")
            if not isinstance(command,str) or not command.strip():
                commands.append(dict(ordinal=attempts[attempt],group=None,flags=[]))
                continue
            # Same literal text does not prove equal workspace state or equal test output.
            group = groups.setdefault(command,len(groups)+1)
            commands.append(dict(ordinal=attempts[attempt],group=group,flags=classify(command)))
    return sorted(commands,key=lambda x:x["ordinal"])


def report(n):
    assert n in (11,18,13,17)
    tag = f"r293-{n}-morphz"
    root = Path("trials")/tag
    assert (root/"result.json").exists()
    with (Path("receipts")/(tag+".jsonl")).open() as stream:
        receipts = sorted(map(json.loads,stream),key=lambda r:r["t"])
    with closing(sqlite3.connect((root/"agent/morphz.db").resolve().as_uri()+"?mode=ro",uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        return dict(continuation=assistant_counts(db),work=analyze(db,receipts),
                    commands=command_groups(db,receipts))


if __name__ == "__main__":
    print(json.dumps(report(int(sys.argv[1])),separators=(",",":")))
