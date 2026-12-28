"""Offline paired measurement of the visible input added by each tool step.

Use two release CLIs. Only the Responses peer is scripted. Each CLI really
runs the commands and changes files in an isolated directory. Token counts
exclude API framing and opaque reasoning. No provider usage is simulated.
"""
import argparse
from collections import defaultdict
from contextlib import redirect_stdout
import hashlib
import json
from pathlib import Path
from statistics import mean
import sys
from unittest.mock import patch

import tiktoken

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / "morphz-evals/tools"))
import tool_profiles_wire as probe
from work_cost import require

SOURCE = (ROOT / "morphz/src/orchestrator/context/exec_receipt.rs").read_text()
CONTENT = ("START-AF45\n" + "".join(f'v_{i:05} = "item {i:05} has value"\n'
                                  for i in range(255)) + "END-6F60\n")


def plan():
    digest = hashlib.sha256(b"three\n").hexdigest()
    return {
        "exec-first": ("exec", {"command": "printf 'first-ok\\n'"}),
        "exec-repeat": ("exec", {"command": "printf 'next-ok\\n'"}),
        "exec-empty": ("exec", {"command": "true"}),
        "edit": ("edit", {"path": "one.txt", "expected_sha256": probe.GUARD,
                          "edits": [{"old_text": probe.OLD, "new_text": "two\n"}]}),
        "write": ("write", {"path": "new.txt", "mode": "create", "content": CONTENT}),
        "edit+verify": [
            ("edit", {"path": "one.txt", "expected_sha256": hashlib.sha256(b"two\n").hexdigest(),
                      "edits": [{"old_text": "two\n", "new_text": "three\n"}]}),
            ("exec", {"after_edits": True, "command":
                      f'test "$(shasum -a 256 one.txt | cut -d " " -f1)" = {digest} && printf VERIFY-PASSED'}),
        ],
        "exec-source": ("exec", {"command": "cat sample.rs"}),
        "exec-preview": ("exec", {"command": "cat sample.rs", "max_output_tokens": 96}),
        "exec-failure": ("exec", {"command": "printf failed-at-774; exit 7"}),
    }


def run_fixture(binary, requests, steps, check):
    respond = probe.respond

    def record(handler, request, *args, **kwargs):
        requests.append(request["input"])
        return respond(handler, request, *args, **kwargs)

    with (patch.object(probe, "exec_receipt_fixture", steps),
          patch.object(probe, "check_exec_receipts", check),
          patch.object(probe, "respond", record), patch.object(probe, "EVALUATION", probe.MINI),
          redirect_stdout(sys.stderr)):
        return probe.fixture(binary, scenario="exec-receipt", one_shot=True,
                             settings='\n[tools]\nexclude=["delegate"]\n')


def measure(binary, encode, candidate):
    sequence, requests = plan(), []
    samples = {}

    def steps(work):
        nonlocal directory
        directory = work
        (work / "sample.rs").write_text(SOURCE)
        return list(sequence.values())

    def check(_db, _bodies, _tools):
        require((directory / "one.txt").read_bytes() == b"three\n"
                and (directory / "new.txt").read_bytes() == CONTENT.encode(),
                "incorrect edit or write")
        require(len(requests) == len(sequence) + 1, "unplanned request")
        for key, prev, curr in zip(sequence, requests, requests[1:]):
            require(curr[:len(prev)] == prev, f"{key} changed a previously sent item")
            additions = curr[len(prev):]
            calls = [v for v in additions if v.get("type") == "function_call"]
            results = [v for v in additions if v.get("type") == "function_call_output"]
            steps = sequence[key] if isinstance(sequence[key], list) else [sequence[key]]
            require([(c["name"], json.loads(c["arguments"])) for c in calls] == steps
                    and [c["call_id"] for c in calls] == [r["call_id"] for r in results],
                    f"{key} lost a native call or changed arguments")
            text = [c["arguments"] for c in calls] + [r["output"] for r in results]
            for item in additions:
                parts = item.get("content", [])
                text.extend([parts] if isinstance(parts, str) else [p["text"] for p in parts])
            wire = "\n".join(text)
            if key == "write":
                require(wire.count("START-AF45") == wire.count("END-6F60") == 1, "duplicate body")
            if key == "edit+verify":
                require("VERIFY-PASSED" in wire, "verification did not see committed bytes")
            if key == "exec-source":
                # Recover the exact stdout even though the old and new encodings differ.
                receipt = results[0]["output"]
                if candidate:
                    output = json.JSONDecoder(strict=False).raw_decode(receipt.split("(output ", 1)[1])[0]
                else:
                    data = json.JSONDecoder(strict=False).raw_decode(receipt.split("(text ", 1)[1])[0]
                    output = json.loads(data)["output"]
                require(output == SOURCE, "command output changed")
            if key == "exec-preview":
                require("output preview" in wire and "exec-completed" not in wire, "hid truncation")
            if candidate:
                for call, result in zip(calls, results):
                    out = result["output"]
                    if call["name"] in ("edit", "write"):
                        require("(file-change (ref @e" in out, "file event was not attached")
                    elif key == "exec-preview":
                        continue
                    elif key == "exec-failure":
                        require("failed-at-774" in out and "exec-completed" not in out, "hid failure")
                    else:
                        require("(exec-completed (exit_code 0)" in out and "(artifact_path " in out,
                                "missing command proof")
                        require(("(effective_boundary (same-as @e" in out) == (key != "exec-first"),
                                "wrong execution boundary")
            samples[key] = sum(len(encode(part)) for part in text)

    directory = None
    tools = run_fixture(binary, requests, steps, check)
    return samples, tools


def compare(before, after):
    encode = tiktoken.get_encoding("o200k_base").encode_ordinary
    samples = defaultdict(list)
    reference = None
    arms = [("before", before), ("after", after)]
    for pair in (arms, arms[::-1], arms):
        for side, binary in pair:
            steps, tools = measure(binary.resolve(), encode, side == "after")
            require(reference is None or tools == reference, "changed tool definitions")
            reference = tools
            for key, count in steps.items():
                samples[key, side].append(count)
    return {key: {side: round(mean(samples[key, side]), 1) for side, _ in arms}
            for key in plan()}


def short_output_scenario(run, measures):
    """Apply the small-output deltas to #48, holding the recorded path fixed."""
    with (run / "analysis/requests.jsonl").open() as stream:
        rows = [r for r in map(json.loads, stream) if r["tag"] == "solo-48-morphz"]
    actions = json.loads((run / "threads/actions-current.json").read_text())
    require(len(rows) == actions["requests"] == 61 and len({r["thread"] for r in rows}) == 1
            and all(a["ordinal"] == i and b["cached"] == a["input"] - 3
                    for i, (a, b) in enumerate(zip(rows, rows[1:]), 1)),
            "extrapolation requires the original solo-48 trajectory")
    weight = sum(r["uncached"] + 0.05 * r["cached"] + 5 * r["output"] for r in rows)
    first = True
    saved_miss = saved_hit = 0
    count = 0
    for r in rows[:-1]:
        i = r["ordinal"]
        call = actions["calls"].get(str(i), {})
        if not call.get("success") or call.get("callback"):
            continue
        kind = call["tool"]
        require(r["tool_calls"] == [kind], "mismatched action index")
        if kind == "exec" and call.get("nonzero") is False:
            key = "exec-first" if first else "exec-repeat"
            first = False
        elif kind == "edit":
            key = "edit"
        else:
            continue
        d = measures[key]["before"] - measures[key]["after"]
        # One new miss in i+1, followed by n-i-1 cached reads.
        saved_miss += d
        saved_hit += d * (len(rows) - i - 1)
        count += 1
    saving = saved_miss + 0.05 * saved_hit
    return dict(eligible_steps=count, saved_uncached=round(saved_miss, 1),
                saved_cached=round(saved_hit, 1), saved_per_append=round(saved_miss / (len(rows) - 1), 1),
                measured_weight=round(weight, 2), estimated_saving=round(saving, 2),
                estimated_pct=round(100 * saving / weight, 3))


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("before", type=Path)
    cli.add_argument("after", type=Path)
    cli.add_argument("--trajectory", type=Path, help="optional archived solo-48 run for a fixed-path estimate")
    args = cli.parse_args()
    results = compare(args.before, args.after)
    if args.trajectory:
        results["short_output_scenario"] = short_output_scenario(args.trajectory, results)
    print(json.dumps(results, indent=2))
