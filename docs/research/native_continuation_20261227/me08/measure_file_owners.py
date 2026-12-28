"""Compare f869ccfd0 and the execution-linked receipt strategy offline.

Use disposable applications, scripted Responses replies and real file mutations.
Count only input text, arguments and tool results. Never infer billing or cache hits.
"""
import argparse
from collections import defaultdict
from contextlib import redirect_stdout
import json
from pathlib import Path
import re
from statistics import mean
import sys
from tempfile import TemporaryDirectory

import tiktoken

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "morphz-evals/tools"))
import work_cost
from work_cost import environment, require, run_turn
from work_cost_topology import Fixture, MODEL, READ
from work_cost_wire import respond

START = "RESTART-CANARY-91"
END = "RESTART-END-15"


def values(items):
    for item in items:
        for field in ("arguments", "output", "content"):
            data = item.get(field)
            if isinstance(data, str):
                yield data
            elif isinstance(data, list):
                yield from (part["text"] for part in data if "text" in part)


def run(binary, case):
    long = case == "long"
    content = START + "\n" + (
        "".join(f"第{i:05}行 复核中文与英文二进制边界 end {i:06}\n" for i in range(243))
        if long else "复核中文字行\n" * 200
    ) + END + "\n"
    write = ("write", {"path": "check.txt", "mode": "create", "content": content})
    inputs = []

    def answer(h, request, meta):
        inputs.append(request["input"])
        return respond(h, request, meta, opaque=True)

    def retire():
        first = inputs[1][len(inputs[0]):]
        receipt, = [v["output"] for v in first if v.get("type") == "function_call_output"]
        result = re.search(r"\(observation \(ref (@e\d+)\)", receipt)[1]
        attached = re.search(r"\(file-change \(ref (@e\d+)\)", receipt)
        # Older versions send a separate observation following the native result.
        change = attached[1] if attached else re.search(
            r"\(observation \(ref (@e\d+)\)", next(values([first[-1]])))[1]
        require(result != change, "file and tool evidence need different event IDs")
        ref = result if case == "tool_output" else change
        return ("context_tx", {
            "transaction": f"(context-tx (base-version 0) (reason done) (retire {ref}))"
        })

    with (
        TemporaryDirectory() as tmp,
        environment(binary, MODEL, "registered", Path(tmp), answer, max_requests=10) as env,
    ):
        f = Fixture(env, Path(tmp), None)

        def turn(label, plan):
            f.meter.plan = plan
            msg = f.ipc({"text": label, "id": label, "posture": "work", "annotations": "off"})
            msg["activation"].update(dispatch_mode="parallel", reasoning_effort="high")
            _, replies, _, state = run_turn(env, msg, timeout=45)
            require(len(replies) == 1 and not f.meter.plan, "incomplete task")
            return state["maintenance"]

        tidy = case in ("tool_output", "file_change")
        steps = [READ, ["NOTE-TAG-933", write], READ] if long else [write, READ]
        require(turn("create", steps + ([retire, READ] if tidy else [])) == int(tidy),
                "wrong maintenance count")
        require((Path(tmp) / "work/check.txt").read_text() == content, "wrong file")
        before, after, read = inputs[int(long):int(long) + 3]
        require(after[:len(before)] == before and read[:len(after)] == after, "prefix changed")
        call, = [item for item in after[len(before):] if item.get("type") == "function_call"]
        require(json.loads(call["arguments"]) == write[1], "wrong invocation")
        if tidy:
            require(len(inputs) == 5, "wrong number of maintenance steps")
            return {"post_" + case: inputs[3]}
        turn("continue", [])
        f.meter.restart_runtime()
        turn("restarted", [])
        require(len(inputs) == 5 + long, "wrong number of steps")
        return {"write": after[len(before):], "new_root": inputs[-2], "restart": inputs[-1]}


def compare(before, after, runs=3, host_root=None):
    if host_root:
        work_cost.ROOT = host_root.resolve()
    encode = tiktoken.get_encoding("o200k_base").encode_ordinary
    samples = defaultdict(list)
    require(runs > 0, "runs must be positive")
    for case in ("short", "long", "file_change", "tool_output"):
        for iteration in range(runs):
            arms = [("before", before), ("after", after)]
            for arm, binary in arms[::-1] if iteration % 2 else arms:
                for stage, items in run(binary.resolve(), case).items():
                    fields = list(values(items))
                    counts = [sum(s.count(mark) for s in fields) for mark in (START, END)]
                    expected = [1, 1] if stage == "write" or arm == "after" else (
                        [2, 1] if case == "long" else [2, 2])
                    require(counts == expected, f"{arm} {case} {stage} marker counts {counts}")
                    samples[case + "/" + stage, arm].append(sum(len(encode(s)) for s in fields))
        print(f"verified {case}", file=sys.stderr, flush=True)
    return {key: {arm: mean(samples[key, arm]) for arm in ("before", "after")}
            for key, side in samples if side == "before"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--host-root", type=Path)
    with redirect_stdout(sys.stderr):
        result = compare(**vars(parser.parse_args()))
    print(json.dumps(result, indent=2))
