"""Read-only supplement, deidentify context transactions before leaving the execution node."""
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

from .diagnostic_export import hash_id
from .trace_overlap import outputs

REASON_TERMS = ("already", "incorporated", "extracted", "context", "pressure", "space",
                "headroom", "summary", "summarized", "recorded", "old", "large", "earlier",
                "stale", "obsolete", "redundant", "duplicate", "completed", "raw", "resolved",
                "superseded", "unchanged", "working tree", "source", "files", "tests", "reread",
                "available", "notes", "上下文", "已完成", "重复", "过时", "已保存", "可重读")


def receipt(i, tx):
    reason = tx.get("reason") or ""
    values = tx.get("token_effect") or {}
    status = tx.get("status")
    return dict(ordinal=i, status=status if status in ("committed","rejected","failed") else None,
                transaction=hash_id(tx.get("transaction_id")), reason=hash_id(reason) if reason else None,
                reason_terms=[t for t in REASON_TERMS if t in reason.lower()],
                before=tx.get("before_version"), after=tx.get("after_version"),
                operations=dict(Counter(c["operation"] for c in tx.get("changes", []))),
                estimates={k:values.get(k) for k in ("estimated_before", "estimated_after",
                           "estimated_immediate_relief", "estimated_eventual_relief")})


def audit(root, tag):
    path = root/"trials"/tag/"agent"/"morphz.db"
    with (root/"receipts"/(tag+".jsonl")).open() as src:
        rows = sorted(map(json.loads, src), key=lambda r:r["t"])
    with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro",uri=True)) as db:
        tools, _ = outputs(db, rows)
    result = []
    for i,tool,_,text in tools:
        if tool != "context_tx":
            continue
        try:
            tx = json.loads(text)
        except ValueError:
            tx = {}
        result.append(receipt(i,tx if isinstance(tx,dict) else {}))
    return result


if __name__ == "__main__":
    rank = int(sys.argv[1])
    assert rank in (11,18,13,17)
    historical = len(sys.argv) == 3 and sys.argv[2] == "historical"
    base = Path("../run-b613") if historical else Path(".")
    name = f"{'p1' if historical else 'd'}-{rank}-morphz"
    print(json.dumps(audit(base,name),separators=(",",":")))
