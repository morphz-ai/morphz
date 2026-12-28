"""Inspect visible quoting in the local CLI. No inference or billing.

Quote counts apply only to the selected string, excluding surrounding fields.
The two search results come from this small synthetic, disposable fixture.
"""
import argparse
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3

from measure_tool_steps import SOURCE, require, run_fixture, tiktoken


def quoted(text):
    # All fixture payloads have spaces, newlines or quotes.
    return '"' + text.replace('\\', '\\\\').replace('"', '\\"') + '"'


def audit(binary):
    requests = []
    encode = tiktoken.get_encoding("o200k_base").encode_ordinary
    result = {}

    def recall():
        receipt, = [item["output"] for item in requests[1] if item.get("type") == "function_call_output"]
        return "recall", {"event_id": re.search(r"\(observation \(ref (@e\d+)\)", receipt)[1]}

    plan = {
        "exec": ("exec", {"command": "cat sample.rs"}),
        "failed": ("exec", {"command": "cat sample.rs; exit 6"}),
        "read": ("read", {"path": "sample.rs"}),
        "text": ("read", {"path": "sample.rs", "view": "text"}),
        "rows": ("read", {"path": "sample.csv", "view": "rows"}),
        "small": ("search", {"query": "exec_result", "paths": ["sample.rs"]}),
        "large": ("search", {"query": "output", "paths": ["sample.rs"]}),
        "recall": recall,
    }

    def setup(work):
        (work / "sample.rs").write_text(SOURCE)
        (work / "sample.csv").write_text("id,name,details\n" + "".join(
            f'{i},foo,"Some, ""quotes"" {i}"\n' for i in range(125)))
        return list(plan.values())

    def check(db, _bodies, _tools):
        require(len(requests) == len(plan) + 1, "unexpected number of steps")
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            searches = [s for s, in conn.execute(
                "SELECT json_extract(payload, '$.text') FROM events INDEXED BY idx_events_topic "
                "WHERE topic='chat/tool_output' AND json_extract(payload,'$.tool_name')='search' "
                "AND length(json_extract(payload,'$.text')) <= 65536 ORDER BY rowid LIMIT 3")]
        require(len(searches) == 2, "expected two small local source receipts")
        for key, prev, curr in zip(plan, requests, requests[1:]):
            require(curr[:len(prev)] == prev, "previous input changed")
            out, = [v["output"] for v in curr[len(prev):] if v.get("type") == "function_call_output"]
            field = "(output " if key == "exec" else "(text "
            raw, _ = json.JSONDecoder(strict=False).raw_decode(out.split(field, 1)[1])
            if key in ("small", "large"):
                original = searches[int(key == "large")]
                hits = json.loads(original)
                compact = json.dumps(hits, ensure_ascii=False, separators=(",", ":"))
                require(json.loads(compact) == hits, "changed search data")
                result[key] = dict(matches=hits["count"], original_chars=len(original),
                                   visible_chars=len(raw), compact_chars=len(compact),
                                   visible_tokens=len(encode(quoted(raw))),
                                   compact_tokens=len(encode(quoted(compact))))
                continue
            if key in ("exec", "read"):
                require(SOURCE in raw, "missing literal source")
                result[key] = "direct source"
                continue
            value = json.loads(raw)
            if key in ("text", "rows"):
                body = value["content"]["text" if key == "text" else "rows_csv"]
            else:
                body = value["output" if key == "failed" else "text"]
            if key in ("text", "failed"):
                require(SOURCE == body, "source bytes differ")
            nested = quoted(json.dumps(body, ensure_ascii=False)[1:-1])
            require(nested[1:-1] in out, "unrecognized string representation")
            result[key] = dict(chars=len(body), nested=len(encode(nested)),
                               single=len(encode(quoted(body))))

    run_fixture(binary.resolve(), requests, setup, check)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    print(json.dumps(audit(parser.parse_args().binary), indent=2))
