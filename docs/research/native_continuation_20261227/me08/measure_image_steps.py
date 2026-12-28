"""Replay the tool group sizes from ME-08 #47 with safe local fixtures.

The real CLI executes the tools. The Responses peer is scripted. This measures
visible text only, never provider usage, quality, pixels or an actual bill.
"""
import argparse
import base64
from collections import Counter
from contextlib import redirect_stdout
import hashlib
import json
from pathlib import Path
import sys
from unittest.mock import patch

import tiktoken

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "morphz-evals/tools"))
import tool_profiles_wire as probe
from work_cost import require

# Only the kinds and grouping of the 80 calls are taken from the archive.
# R = text read, I = image read, X = exec, W = write, E = edit.
GROUPS = (
    "RRX XR I X I X I X X X I W X II X I X I X I X I W X III E X IIII X IIX "
    "X II IIIX IX II X I X IIII X II I E X IIII X IX IIIX IX II"
).split()
NAMES = dict(R="read", I="read", X="exec", W="write", E="edit")


def check_archive(root):
    with (root / "messages.jsonl").open() as f:
        msgs = [x for x in map(json.loads, f) if x["trial"] == "core-47-morphz"]
    join = json.loads((root / "analysis/join47-new.json").read_bytes())
    require(not join["missing"] and not join["ambiguous"], "inconclusive image mapping")
    counts = Counter(item[1] for item in join["matched"])
    require(len(msgs) == len(GROUPS) + 1 and sum(counts.values()) == 46, "wrong archive")
    for i, (group, msg) in enumerate(zip(GROUPS, msgs[1:]), 2):
        require(group.count("I") == counts[i] and
                [NAMES[c] for c in group] == msg["representation"]["native_calls"],
                f"archive group mismatch at {i}")


def plan(work, refs):
    def call(kind, key):
        name = NAMES[kind]
        if kind == "I":
            path = f"pic-{len(refs):02}.png"
            data = probe.chart("RBGY", height=64 + len(refs))
            (work / path).write_bytes(data)
            refs[path] = "img-" + hashlib.sha256(data).hexdigest()[:16]
            return name, {"path": path}
        if kind == "R":
            return name, {"path": "one.txt"}
        if kind == "X":
            return name, {"command": f"printf output-{key}"}
        if kind == "W":
            return name, {"path": f"new-{key}.txt", "mode": "create", "content": "ok"}
        path = f"edit-{key}.txt"
        (work / path).write_text(probe.OLD)
        return name, {"path": path, "expected_sha256": probe.GUARD,
                      "edits": [{"old_text": probe.OLD, "new_text": "two\n"}]}

    result = []
    for i, group in enumerate(GROUPS):
        calls = [call(kind, f"{i}-{k}") for k, kind in enumerate(group)]
        result.append(calls if len(calls) > 1 else calls[0])
    return result


def run(binary, enc, candidate):
    requests, refs = [], {}
    respond = probe.respond

    def record(handler, req, meta, **kwargs):
        requests.append(req["input"])
        return respond(handler, req, meta, opaque=True)

    with (patch.object(probe, "exec_receipt_fixture", lambda work: plan(work, refs)),
          patch.object(probe, "check_exec_receipts", lambda *args: None),
          patch.object(probe, "respond", record), redirect_stdout(sys.stderr)):
        probe.fixture(binary.resolve(), scenario="exec-receipt", one_shot=True)
    require(len(requests) == len(GROUPS) + 1, "wrong number of requests")
    images = set()
    stats = Counter()
    for i, group in enumerate(GROUPS, 1):
        prev, curr = requests[i - 1:i + 1]
        require(curr[:len(prev)] == prev, f"prefix changed at {i+1}")
        added = curr[len(prev):]
        calls = [x for x in added if x.get("type") == "function_call"]
        results = [x for x in added if x.get("type") == "function_call_output"]
        require([x["name"] for x in calls] == [NAMES[c] for c in group]
                and sorted(x["call_id"] for x in calls) == sorted(x["call_id"] for x in results)
                and any(x.get("encrypted_content") == f"opaque-{i}" for x in added),
                f"missing native continuation at {i+1}")
        by_call = {r["call_id"]: r["output"] for r in results}
        expected = set()
        for code, call in zip(group, calls):
            output = by_call[call["call_id"]]
            require("(tool-status success)" in output, f"failed fixture call at {i+1}")
            if code == "I":
                path = json.loads(call["arguments"])["path"]
                require(refs[path] in output, f"wrong reference for {path}")
                expected.add(refs[path])
        if candidate:
            require(any("(tool-step " in r["output"] for r in results), f"missing step {i+1}")
        stats["calls"] += len(calls)
        pixels = 0
        for x in added:
            fields = [x.get("arguments", ""), x.get("output", "")]
            for part in x.get("content", []):
                if part["type"] == "input_image":
                    data = base64.b64decode(part["image_url"].split(",", 1)[1], validate=True)
                    key = "img-" + hashlib.sha256(data).hexdigest()[:16]
                    require(key in expected and key not in images and
                            fields[-1] == f"[{key}]", "unbound image")
                    images.add(key)
                    pixels += 1
                else:
                    fields.append(part["text"])
            status = any("(operation set-active-evaluation)" in text for text in fields)
            value = sum(len(enc.encode_ordinary(text)) for text in fields)
            copies = len(requests) - i
            stats["added"] += value
            stats["carried"] += copies * value
            stats["status_count"] += int(status)
            stats["status_text"] += value * int(status)
            stats["status_carried"] += value * copies * int(status)
        require(pixels == group.count("I"), f"wrong group at {i+1}")
    require(len(images) == 46 and set(refs.values()) == images, "lost image references")
    if candidate:
        require(not stats["status_count"], "ordinary fixture retained redundant evaluations")
    stats["images"] = len(images)
    stats["pairs"] = len(requests) - 1
    return dict(stats)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--archive", type=Path)
    args = parser.parse_args()
    if args.archive:
        check_archive(args.archive)
    tokenizer = tiktoken.get_encoding("o200k_base")
    for label, path in (("before", args.before), ("after", args.after)):
        result = run(path, tokenizer, label == "after")
        print(label, json.dumps(result, sort_keys=True), flush=True)
