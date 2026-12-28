"""Offline dependency control for ME-08 #46. No real task content or model calls.

Only tool types and group boundaries are taken from the trace. Every command
following a writer and all read paths are deliberately knowable ahead of time.
"""
import argparse
from collections import Counter
from contextlib import redirect_stdout
import json
from pathlib import Path
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "morphz-evals/tools"))
import tool_profiles_wire as p
from work_cost import require

GROUPS = "R RRRRR X X W X E X X W X X X R R R S X R X X X R W X W X X E X X X X X X X X W X R X".split()
NAMES = dict(R="read", X="exec", W="write", E="edit", S="search")


def check_archive(root):
    with (root / "analysis/requests.jsonl").open() as f:
        rows = [r for r in map(json.loads, f) if r["label"] == "core-46-morphz"]
    require([[NAMES[t] for t in g] for g in GROUPS] + [[]] ==
            [r["tool_selection"] for r in rows], "archive mismatch")
    # Merging a writer with the next command would remove the intervening
    # request. The same writer's new input would first be billed one step later.
    between = [r for i, r in enumerate(rows[1:], 1) if GROUPS[i-1] in ("W", "E")]
    require(all(r["tool_selection"] == ["exec"] for r in between), "wrong pairs")
    print("historical intermediate requests", [r["ordinal"] for r in between],
          "input", sum(r["input"] for r in between))
    reads = [r for i, r in enumerate(rows[1:], 1) if GROUPS[i-1:i+1] == ["R", "R"]]
    print("historical between reads", [r["ordinal"] for r in reads],
          "input", sum(r["input"] for r in reads))


def trial(binary, batch, join_reads=False):
    requests = []
    verified = []
    read_markers = []

    def plan(work):
        script = []
        for i, group in enumerate(GROUPS):
            if group in ("W", "E"):
                path = f"case-{i}.txt"
                value = f"record-{i}"
                if group == "W":
                    writer = "write", {"path": path, "mode": "create", "content": value}
                else:
                    (work / path).write_text(p.OLD)
                    writer = "edit", {"path": path, "expected_sha256": p.GUARD,
                                      "edits": [{"old_text": p.OLD, "new_text": value}]}
                # The marker is not present in the input command as a literal.
                verify = {"command": f'test "$(cat {path})" = {value} && printf "PASS-%d" {i}'}
                if batch:
                    script.append([writer, ("exec", dict(verify, after_edits=True))])
                else:
                    script.extend([writer, ("exec", verify)])
                verified.append(f"PASS-{i}")
            elif group.startswith("R"):
                calls = []
                for j in range(len(group)):
                    name = f"row-{i}-{j}.txt"
                    read_markers.append(f"row-proof-{i}-{j}!")
                    (work / name).write_text(read_markers[-1])
                    calls.append(("read", {"path": name}))
                if join_reads and i and GROUPS[i-1] == group == "R":
                    prev = script.pop()
                    script.append((prev if isinstance(prev, list) else [prev]) + calls)
                else:
                    script.append(calls[0] if len(calls) == 1 else calls)
            elif group == "S":
                script.append(("search", {"query": "proof", "paths": ["src"]}))
            elif GROUPS[i-1] not in ("W", "E"):
                script.append(("exec", {"command": f"printf control-{i}"}))
        return script

    respond = p.respond

    def capture(handler, req, meta, **kwargs):
        requests.append(req["input"])
        return respond(handler, req, meta, opaque=True)

    with (patch.object(p, "exec_receipt_fixture", plan),
          patch.object(p, "check_exec_receipts", lambda *args: None),
          patch.object(p, "respond", capture), redirect_stdout(sys.stderr)):
        p.fixture(binary.resolve(), scenario="exec-receipt", one_shot=True)
    require(len(verified) == 7 and len(requests) == 42 - 7*batch - 2*join_reads, "wrong grouping")
    for prev, curr in zip(requests, requests[1:]):
        require(curr[:len(prev)] == prev, "lost a prefix")
    final = requests[-1]
    calls = [v for v in final if v.get("type") == "function_call"]
    outputs = [v for v in final if v.get("type") == "function_call_output"]
    require(Counter(v["name"] for v in calls) == Counter(NAMES[t] for g in GROUPS for t in g)
            and sorted(v["call_id"] for v in calls) == sorted(v["call_id"] for v in outputs),
            "missing call or result")
    require(all("(tool-status success)" in o["output"] for o in outputs), "failed fixture call")
    require(sum(json.loads(c["arguments"]).get("after_edits", False) for c in calls)
            == (7 if batch else 0), "incorrect dependency")
    for check in verified + read_markers:
        require(sum(check in o["output"] for o in outputs) == 1, "wrong commit or check")
    label = "writers+reads" if join_reads else "writers" if batch else "separate"
    print(label, len(requests), "requests",
          len(calls), "calls", len(verified), "passed checks", len(requests)-1, "prefixes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--archive", type=Path)
    args = parser.parse_args()
    if args.archive:
        check_archive(args.archive)
    trial(args.binary, False)
    trial(args.binary, True)
    trial(args.binary, True, join_reads=True)
