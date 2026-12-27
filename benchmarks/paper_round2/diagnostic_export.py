"""Read-only ME-08 event export. No instructions, arguments, code or outputs in stdout."""
from collections import Counter, defaultdict
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import sys

from .tool_inventory import indexed
from .trace_overlap import blocks, outputs, read_lines, reads, summarize
from .usage_events import signature


def hash_id(v):
    return hashlib.sha256(v.encode()).hexdigest() if isinstance(v, str) else None


def file_reads(rows, retired):
    usable = []
    missing = []
    for i, tool, event, text in rows:
        if tool == "read":
            try:
                read_lines(text)
            except ValueError:
                missing.append(i)
                tool = "other"  # never count a partially understood batch as all seen
        usable.append((i, tool, event, text))
    return dict(**reads(usable, retired), unknown_pages=missing)


def exec_blocks(rows, retired):
    # Keep output boundaries and never count other calls selected in the same request.
    ids = [(i, event, text) for i, tool, event, text in rows if tool == "exec"]
    return summarize(blocks(ids, retired, by_event=True))


def report(db, receipts):
    wire = {signature({"digest": r["sha"]}): i for i, r in enumerate(receipts, 1)}
    usage, attempts, selected = {}, {}, defaultdict(list)
    for (payload,) in indexed(db, "runtime/model_usage", "payload"):
        obj = json.loads(payload)
        i = wire[obj["cache_wire"]["request"]]
        attempts[obj["model_attempt_id"]] = i
        view = (obj.get("context_shadow") or {}).get("view") or {}
        fields = ("maintenance_space", "delta_reason", "maintenance_assignment", "new_seed",
                  "after_commit", "retry", "initial_budget", "final_budget", "encoded", "full")
        u = obj.get("usage") or {}
        usage[i] = dict(ordinal=i, digest=receipts[i-1]["sha"],
                        view={k: view.get(k) for k in fields},
                        usage={k: u.get(k) for k in ("input_tokens", "cached_input_tokens",
                              "output_tokens", "reasoning_tokens")},
                        ids={k: hash_id(obj.get(k)) for k in ("session_id", "thread_id",
                            "activation_id", "model_attempt_id", "root_turn_id", "model_route_id")})
    if len(usage) != len(receipts):
        raise ValueError("missing usage")
    for (payload,) in indexed(db, "runtime/tool_calls_selected", "payload"):
        obj = json.loads(payload)
        i = attempts[obj["model_attempt_id"]]
        for tool in obj["calls"]:
            selected[i].append(dict(name=tool["name"], truncated=tool["truncated"],
                arg_hash=hash_id(tool["arguments"]), arg_size=tool["arguments_chars"]))
    rows, retired = outputs(db, receipts)
    source = {e: i for i, _, e, _ in rows}
    for i, tool, event, text in rows:
        out = dict(tool=tool, chars=len(text), digest=hash_id(text), retired_at=retired.get(event))
        if tool == "context_tx" and text.lstrip().startswith("{"):
            changes = json.loads(text).get("changes", [])
            out["operations"] = dict(Counter(v["operation"] for v in changes))
            out["retired_sources"] = [source.get(v["target"]) for v in changes if v["operation"]=="retire"]
            out["reason_hashes"] = sorted({hash_id(v["detail"]) for v in changes if v.get("detail")})
        usage[i].setdefault("results", []).append(out)
    for i, u in usage.items():
        u["selected"] = selected[i]
    return dict(requests=[usage[i] for i in sorted(usage)], retired=len(retired),
                reads=file_reads(rows, retired), commands=exec_blocks(rows, retired))


def trial(n):
    assert n in (11, 18, 13, 17)
    tag = f"d-{n}-morphz"
    path = Path("trials")/tag/"agent"/"morphz.db"
    with (Path("receipts")/(tag+".jsonl")).open() as f:
        receipts = sorted(map(json.loads, f), key=lambda r: r["t"])
    with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=1")
        return report(db, receipts)


if __name__ == "__main__":
    print(json.dumps(trial(int(sys.argv[1])), separators=(",", ":")))
