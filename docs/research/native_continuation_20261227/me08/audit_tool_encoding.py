"""Inspect visible quoting in the local CLI. No inference or billing.

Quote counts apply only to the selected string, excluding surrounding fields.
The two search results come from this small synthetic, disposable fixture.
"""
import argparse
import csv
import io
from contextlib import closing
import json
from pathlib import Path
from statistics import mean
import re
import sqlite3

from measure_tool_steps import SOURCE, require, run_fixture, tiktoken


def quoted(text):
    if text and not re.search(r"""[\s()'"]""", text):
        return text
    return '"' + text.replace('\\', '\\\\').replace('"', '\\"') + '"'


def verify_projected(key, out, raw):
    """Reconstruct the original receipt from the wire, including the next cursor."""
    decoder = json.JSONDecoder(strict=False)
    raw_result = out.split("(json-result (metadata ", 1)[1]
    meta, end = decoder.raw_decode(raw_result)
    payload = raw_result[end + 2:]
    meta = json.loads(meta)
    saved = json.loads(raw)
    if key in ("small", "large"):
        matches = saved.pop("matches")
        require(meta == saved, "search metadata changed")

        def hit(row):
            lines = " ".join(f'(line {v["line"]} (text {quoted(v["text"])}))' for v in row["context"])
            return f'(match (path {quoted(row["path"])}) (line {row["line"]}) (context {lines}))'

        require(payload.startswith("(matches " + " ".join(map(hit, matches)) + ")"),
                "a search match was dropped, changed, reordered or truncated")
        return dict(matches=len(matches), original_chars=len(raw), complete=not meta["truncated"])
    field = {"page1": "content.text", "page2": "content.text", "failed": "output", "text": "content.text", "rows": "content.rows_csv",
             "recall": "text", "json": "content.text"}[key]
    require(payload.startswith(f"({field} "), "wrong projection field")
    body, _ = decoder.raw_decode(payload[len(field) + 2:])
    if key == "rows":
        rows = saved["content"].pop("rows")
        first = meta["content"].pop("first_row")
        cells = list(csv.reader(io.StringIO(body, newline="")))
        require([{"row": first + i, "values": v} for i, v in enumerate(cells)] == rows, "CSV changed")
    elif key in ("text", "json", "page1", "page2"):
        meta["content"]["text"] = body
    else:
        meta[field] = body
    require(meta == saved, f"{key} receipt differs from original")
    if key == "json":
        require(json.loads(body) == {"values": ['"line"   text'] * 150}, "JSON value changed")
    if key in ("text", "failed"):
        require(body == SOURCE, "source bytes differ")
    return dict(chars=len(body), single=len(tiktoken.get_encoding("o200k_base").encode_ordinary(quoted(body))))


def audit(binary, check_projection=False):
    requests = []
    encode = tiktoken.get_encoding("o200k_base").encode_ordinary
    result = {}

    def recall():
        receipt, = [item["output"] for item in requests[1] if item.get("type") == "function_call_output"]
        return "recall", {"event_id": re.search(r"\(observation \(ref (@e\d+)\)", receipt)[1]}

    def resume():
        out = next(item["output"] for item in reversed(requests[-1]) if item.get("type") == "function_call_output")
        field = "(json-result (metadata " if "(json-result (metadata " in out else "(text "
        raw, _ = json.JSONDecoder(strict=False).raw_decode(out.split(field, 1)[1])
        return "read", json.loads(raw)["next"]

    plan = {
        "exec": ("exec", {"command": "cat sample.rs"}),
        "failed": ("exec", {"command": "cat sample.rs; exit 6"}),
        "read": ("read", {"path": "sample.rs"}),
        "text": ("read", {"path": "sample.rs", "view": "text"}),
        "rows": ("read", {"path": "sample.csv", "view": "rows"}),
        "small": ("search", {"query": "exec_result", "paths": ["sample.rs"]}),
        "large": ("search", {"query": "output", "paths": ["sample.rs"]}),
        "recall": recall,
        "json": ("read", {"path": "data.json", "view": "json"}),
        "page1": ("read", {"path": "sample.rs", "view": "text", "select": {"limit": 7000}}),
        "page2": resume,
    }

    def setup(work):
        (work / "sample.rs").write_text(SOURCE)
        (work / "sample.csv").write_text("id,name,details\n" + "".join(
            f'{i},foo,"Some, ""quotes"" {i}"\n' for i in range(125)))
        (work / "data.json").write_text(json.dumps({"values": ['"line"   text'] * 150}, indent=4))
        return list(plan.values())

    def check(db, _bodies, _tools):
        require(len(requests) == len(plan) + 1, "unexpected number of steps")
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            rows = [s for s, in conn.execute(
                "SELECT json_extract(payload, '$.text') FROM events INDEXED BY idx_events_topic "
                "WHERE topic='chat/tool_output' AND length(json_extract(payload,'$.text')) <= 65536 "
                "ORDER BY rowid LIMIT ?", (len(plan) + 1,))]
        require(len(rows) == len(plan), "unexpected fixture receipts")
        first, last = map(json.loads, rows[-2:])
        require(not first["complete"] and last["complete"] and first["ref"] == last["ref"]
                and first["content"]["text"] + last["content"]["text"] == SOURCE,
                "paged read changed bytes or failed to advance")
        for key, prev, curr, stored in zip(plan, requests, requests[1:], rows):
            require(curr[:len(prev)] == prev, "previous input changed")
            out, = [v["output"] for v in curr[len(prev):] if v.get("type") == "function_call_output"]
            count = len(encode(out))
            if "(json-result (metadata " in out:
                result[key] = dict(verify_projected(key, out, stored), receipt_tokens=count, projected=True)
                continue
            require(not check_projection or key in ("exec", "read"), f"expected projection for {key}")
            field = "(output " if key == "exec" else "(text "
            raw, _ = json.JSONDecoder(strict=False).raw_decode(out.split(field, 1)[1])
            if key in ("small", "large"):
                original = stored
                hits = json.loads(original)
                compact = json.dumps(hits, ensure_ascii=False, separators=(",", ":"))
                require(json.loads(compact) == hits, "changed search data")
                result[key] = dict(receipt_tokens=count, matches=hits["count"], original_chars=len(original),
                                   visible_chars=len(raw), compact_chars=len(compact),
                                   visible_tokens=len(encode(quoted(raw))),
                                   compact_tokens=len(encode(quoted(compact))))
                continue
            if key in ("exec", "read"):
                require(SOURCE in raw, "missing literal source")
                result[key] = dict(receipt_tokens=count, direct=True)
                continue
            value = json.loads(raw)
            if key in ("text", "rows", "json", "page1", "page2"):
                body = value["content"]["rows_csv" if key == "rows" else "text"]
            else:
                body = value["output" if key == "failed" else "text"]
            if key in ("text", "failed"):
                require(SOURCE == body, "source bytes differ")
            nested = quoted(json.dumps(body, ensure_ascii=False)[1:-1])
            require(nested[1:-1] in out, "unrecognized string representation")
            result[key] = dict(receipt_tokens=count, chars=len(body), nested=len(encode(nested)),
                               single=len(encode(quoted(body))))

    run_fixture(binary.resolve(), requests, setup, check)
    return result


def compare(before, after):
    """Six CLI launches, identical operations. Measure only the visible result strings."""
    runs = {"before": [], "after": []}
    for order in (("before", "after"), ("after", "before"), ("before", "after")):
        for side in order:
            candidate = side == "after"
            runs[side].append(audit(after if candidate else before, check_projection=candidate))
    keys = runs["before"][0].keys()
    require(all(row.keys() == keys for batch in runs.values() for row in batch),
            "different tool plans")
    stats = {k: {side: round(mean(row[k]["receipt_tokens"] for row in batch), 1)
                 for side, batch in runs.items()} for k in keys}
    for row in stats.values():
        row["saved"] = round(row["before"] - row["after"], 1)
    return stats


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--require-projection", action="store_true")
    parser.add_argument("--compare-to", type=Path, help="previous release CLI to run in three pairs")
    args = parser.parse_args()
    data = (compare(args.compare_to, args.binary) if args.compare_to
            else audit(args.binary, args.require_projection))
    print(json.dumps(data, indent=2))
