"""Offline A/B. Compare two release CLIs using isolated real file operations.

Needs tiktoken's o200k_base data in the local cache. No provider traffic.
"""
import argparse
from collections import defaultdict
from contextlib import closing, redirect_stdout
import json
from pathlib import Path
import sqlite3
from statistics import mean
import sys
from unittest.mock import patch

import tiktoken

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "morphz-evals/tools"))
import tool_profiles_wire as probe
from work_cost import require


def compare(before, after, paired_baseline=False):
    encode = tiktoken.get_encoding("o200k_base").encode_ordinary
    verify = probe.check_large_receipts
    samples = defaultdict(list)

    def measure(work, db, requests, plans, content):
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            rows = conn.execute(
                "SELECT payload FROM events INDEXED BY idx_events_topic "
                "WHERE topic='chat/file_change' ORDER BY rowid LIMIT 3"
            ).fetchall()
        require(len(rows) == 2 and len(requests) == 3, "unexpected event count")
        if arm == "after" and (paired_baseline or "file_commit_v1" in json.loads(rows[0][0])):
            verify(work, db, requests, plans, content)
        for j, (raw,) in enumerate(rows, 1):
            plan = plans[j-1]
            note, action = plan if isinstance(plan, list) else ("", plan)
            name, args = action
            event = json.loads(raw)
            previous, current = requests[j-1]["input"], requests[j]["input"]
            require(event["path"] == args["path"] and (work / event["path"]).read_text() == content
                    and "END-6F60" in event["diff"] and "END-6F60" not in event["text"]
                    and current[:len(previous)] == previous, "changed file or input prefix")
            added = current[len(previous):]
            call, = [q for q in added if q.get("type") == "function_call"]
            out, = [q for q in added if q.get("type") == "function_call_output"]
            require(call["call_id"] == out["call_id"] and call["name"] == name
                    and json.loads(call["arguments"]) == args and note in json.dumps(added),
                    "lost call arguments, note or output")
            values = [call["arguments"], out["output"]]
            for item in added:
                data = item.get("content", [])
                if isinstance(data, str):
                    values.append(data)
                else:
                    values.extend(p["text"] for p in data if p.get("text"))
            copies = sum(v.count("START-AF45") for v in values)
            if (arm == "after" or paired_baseline) and "file_commit_v1" not in event:
                require("committed hunk matches native" in json.dumps(added)
                        and "diff preview identical to @e" in out["output"],
                        "expected the historical adjacent-pair baseline")
            require(copies == (1 if arm == "after" or paired_baseline else 3 + bool(note)),
                    "unexpected marker count, check the baseline")
            samples[name + ("+note" if note else ""), arm].append(
                (copies, sum(len(encode(v)) for v in values)))

    with patch.object(probe, "check_large_receipts", measure), redirect_stdout(sys.stderr):
        seq = [("before", before), ("after", after)]
        for run in (seq, seq[::-1], seq):
            for arm, binary in run:
                for test in ("large-receipts", "large-receipts-progress"):
                    probe.fixture(binary.resolve(), scenario=test)
    return {op + "/" + side: dict(n=len(rows), marker=rows[0][0],
                                  mean_tokens=mean(n for _, n in rows))
            for (op, side), rows in samples.items()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--paired-baseline", action="store_true",
                        help="use the previous adjacent-pair projection as the control")
    print(json.dumps(compare(**vars(parser.parse_args())), indent=2))
