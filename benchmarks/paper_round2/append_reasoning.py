"""Closed-trial ME-08 rank 48 audit. Only digests, signatures and counts leave the node."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3

from .tool_inventory import indexed


def digest(item, *, sort_keys=False):
    raw = json.dumps(item, ensure_ascii=False, separators=(",", ":"), sort_keys=sort_keys).encode()
    return hashlib.sha256(raw).hexdigest()


def audit(db):
    attempts = {}
    for attempt, sig in indexed(db, "runtime/model_usage",
            "json_extract(payload,'$.model_attempt_id'),json_extract(payload,'$.cache_wire.request')"):
        if not attempt or not sig or attempt in attempts:
            raise ValueError("missing or ambiguous attempt")
        attempts[attempt] = sig
    out = {s:dict(assistant_calls=0, tool_calls=0, encrypted_count=0, items=[]) for s in attempts.values()}
    if len(out) != len(attempts):
        raise ValueError("ambiguous request")
    fields = ("json_extract(payload,'$.model_attempt_id'),json_array_length(payload,'$.tool_calls'),"
              "json_extract(payload,'$.provider_continuation.reasoning_items')")
    for attempt, calls, raw in indexed(db, "chat/assistant_call", fields):
        if attempt not in attempts:
            raise ValueError("assistant call without a usage event")
        row = out[attempts[attempt]]
        row["assistant_calls"] += 1
        row["tool_calls"] += calls or 0
        for item in json.loads(raw or "[]"):
            if item.get("type") != "reasoning":
                raise ValueError("unexpected item type")
            encrypted = int(bool(item.get("encrypted_content")))
            row["encrypted_count"] += encrypted
            row["items"].append(dict(sha256=digest(item), sorted_sha256=digest(item, sort_keys=True),
                                     encrypted=encrypted))
    return out


def closed(folder, tag):
    p = folder / "trials" / tag
    if not (p/"result.json").is_file():
        raise ValueError("unfinished trial")
    with closing(sqlite3.connect((p/"agent/morphz.db").resolve().as_uri()+"?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        return audit(db)


if __name__ == "__main__":
    print(json.dumps({"app-48-morphz":closed(Path("."), "app-48-morphz"),
                      "p1-48-morphz":closed(Path("../overnight-b293-wbutfVKZ"), "p1-48-morphz")},
                     separators=(",", ":")))
