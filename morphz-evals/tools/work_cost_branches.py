"""Explicitly paid long-run tests. Never used by offline CI.

Each run gets a blank work directory and DB. Only published aggregate resource
samples and temporary test data can enter the prompt. Verify physical receipts
by digest, since attached children need not finish in dispatch order.
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import (
    RATES,
    WINDOW,
    aggregate,
    digest,
    environment,
    measure,
    record,
    require,
    run_turn,
)
from work_cost_long import long_tasks

MODEL = "gpt-6.3-astra"
SCENARIOS = ("threads", "delegate", "shared", "single")


def batches(scenario):
    base = long_tasks()
    if scenario == "single":
        # A separate pre-pressure control. Never merge its cost into the
        # three long tasks. Two writes must each survive subsequent turns.
        for n, (label, q, answer, _) in enumerate(base[:8], 1):
            yield label, False, q, answer
            if n in (2, 5):
                code = f"AX{n * 71}"
                yield (
                    f"note-{n}",
                    False,
                    f"请用一次 context_tx 只执行 (create check{n} (code {code}))。这是独立的新记录，必须使用 create，不得使用 derive 或退役其他记录。成功后只回复 OK。",
                    "OK",
                )
                yield f"recall-{n}", False, f"只回复认知帧 check{n} 中的复核码。", code
        return
    # Stable additional work during early, mature and post-maintenance phases.
    for n, (name, question, answer, _) in enumerate(base, 1):
        yield name, False, question, answer
        if n not in (5, 16, 28):
            continue
        # Use fresh published samples for the two independent spot checks.
        pairs = base[indices(n)]
        checks = []
        for j, (_, _, a, _) in enumerate(pairs):
            checks.append((f"check-{n}-{j}.txt", a))
        if scenario == "threads":
            task = "。".join(
                f"第{j + 1}个读取 {file} 完成其中的抽查"
                for j, (file, _) in enumerate(checks)
            )
            yield (
                f"group-{n}",
                False,
                (
                    f"追加一次并行审计。必须在同一次 schedule_tx 中用两项 spawn 创建两个 attached 子线程，同时独立处理，两者都要有返回结果。{task}。"
                    "由子线程直接用 read 读取文中的文件，在结果里给出抽查结论。父线程等待并按文件顺序汇总。仅回复两个三元组，中间用分号分隔，不要附加解释。"
                ),
                ";".join(x[1] for x in checks),
            )
        elif scenario == "delegate":
            scope = {5: "blank", 16: "mind_only", 28: "current_session"}[n]
            yield (
                f"delegate-{n}",
                False,
                (
                    f"请用 delegate 安排一个独立子代理复审，mode=attached，context_scope={scope}。子代理用 read 分别读取 {checks[0][0]} 和 {checks[1][0]}，"
                    "按文件里的要求完成两项抽查。父线程不要替它读，等待子代理返回，按文件顺序只回复两个三元组，中间用分号分隔。"
                ),
                ";".join(x[1] for x in checks),
            )
        elif scenario == "shared":
            # The reader has no intervening turns between this read and retire.
            file, a = checks[0]
            yield (
                f"read-{n}",
                True,
                f"这是独立复核会话。请用 read 读取 {file}，完成文件中的抽查。仅回复要求的三元组。",
                a,
            )
            yield (
                f"retire-{n}",
                True,
                (
                    f"复核完毕。请用一次 context_tx 只退役刚才对 {file} 的 read 工具输出那一条观察，不动其他记录，不新增认知。成功后只回复 OK。"
                ),
                "OK",
            )
            yield (
                f"note-{n}",
                True,
                (
                    f"请现在单独用一次 context_tx 创建一条临时认知帧 bench{n}，正文写入本批复核码 AX{n * 71}。不要退役任何记录，成功后只回复 OK。"
                ),
                "OK",
            )
            yield (
                f"recall-{n}",
                False,
                f"查收另一会话刚刚写入的共享认知 bench{n}。只回复该条认知中的复核码。",
                f"AX{n * 71}",
            )


def indices(n):
    start = n + 2 if n == 5 else n + 1
    return slice(start, start + 2)


def files(work):
    tasks = long_tasks()
    for n in (5, 16, 28):
        for j, (_, q, _, _) in enumerate(tasks[indices(n)]):
            require("本批抽查" in q, "expected two ordinary batches")
            (work / f"check-{n}-{j}.txt").write_text(q, encoding="utf-8")


def verify_receipts(events, wire, *, model=MODEL):
    usages = [p for topic, p in events if topic == "runtime/model_usage"]
    by_digest = {r["received"]["request"]: r for r in wire}
    require(
        len(by_digest) == len(wire) == len(usages), "incomplete or repeated attempts"
    )
    return measure(
        events, [by_digest[p["cache_wire"]["request"]] for p in usages], model
    )


def clean(text):
    return re.sub(r"[\s*#`。]", "", text).replace("｜", "|").replace("；", ";")


def run(binary, scenario, out):
    require(not out.exists(), "refusing to replace earlier evidence")
    tasks = list(batches(scenario))
    rates = RATES[MODEL]
    rows = []
    report = {
        "scenario": scenario,
        "model": MODEL,
        "window": WINDOW,
        "rates": rates,
        "effort": "high",
        "version": subprocess.check_output([binary, "version"], text=True).strip(),
        "binary": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "route": digest(os.environ["MORPHZ_EVAL_BASE_URL"].rstrip("/")),
        "fixture": digest(tasks),
        "turns": [],
        "complete": False,
    }
    with (
        TemporaryDirectory() as d,
        environment(binary, MODEL, "registered", Path(d), max_requests=128) as env,
    ):
        meter, ipc, conn, api, sid = env
        files(Path(d) / "work")
        peer = "review"
        if scenario == "shared":
            context = conn.execute(
                "SELECT context_id FROM sessions WHERE id=?", (sid,)
            ).fetchone()[0]
            api(
                "sessions",
                {
                    "id": peer,
                    "title": "Review",
                    "agent_id": api("admin/status")["agent_id"],
                    "mount": {"type": "existing_context", "context_id": context},
                    "context_sharing": "shared",
                },
            )
        for label, other, question, answer in tasks:
            msg = ipc({"text": question, "id": label, "posture": "work"})
            msg["activation"]["dispatch_mode"] = "parallel"
            first = len(meter.rows)
            try:
                events, replies, wire, state = run_turn(
                    (*env[:4], peer if other else sid), msg
                )
                used = verify_receipts(events, wire)
            except Exception:
                report["unsettled"] = [
                    {
                        k: r.get(k)
                        for k in (
                            "http",
                            "model",
                            "input",
                            "output",
                            "cached",
                            "stream_complete",
                        )
                    }
                    for r in meter.rows[first:]
                ]
                record(out, report)
                raise
            rows.extend(used)
            attempts = [p for k, p in events if k == "runtime/model_usage"]
            ids = {p["thread_id"] for p in attempts}
            children = [
                t
                for t in ids
                if conn.execute(
                    "SELECT parent_thread_id FROM threads WHERE id=?", (t,)
                ).fetchone()[0]
                in ids
            ]
            delegations = []
            for session in {p["session_id"] for p in attempts} - {sid, peer}:
                scope = conn.execute(
                    "SELECT context_scope FROM delegations WHERE child_session_id=? LIMIT 1",
                    (session,),
                ).fetchone()
                if scope:
                    delegations.append(scope[0])
            operations = [
                op["operation"]
                for topic, p in events
                if topic == "chat/context_tx_committed"
                for op in p["changes"]
            ]
            matched = bool(replies) and clean(replies[-1].get("text", "")) == clean(
                answer
            )
            verified = (
                not state["total"]
                and matched
                and (not label.startswith("group-") or len(children) == 2)
                and (
                    not label.startswith("delegate-")
                    or (
                        len(delegations) == 1
                        and f"context_scope={delegations[0]}" in question
                    )
                )
                and (not label.startswith("retire-") or operations == ["retire"])
                and (not label.startswith("note-") or operations == ["create"])
            )
            turn = {
                "label": label,
                "pass": verified,
                "answer_correct": matched,
                "attempts": used,
                "children": len(children),
                "delegations": delegations,
                "operations": operations,
                "replies": len(replies),
            }
            report["turns"].append(turn)
            report["totals"] = aggregate(rows, rates)
            report["complete"] = len(report["turns"]) == len(tasks) and len(
                rows
            ) == len(meter.rows)
            record(out, report)
            print(
                label,
                verified,
                turn["children"],
                delegations,
                operations[:6],
                [(r["reason"], r["input"], r["cached"], r["output"]) for r in used],
                flush=True,
            )
    require(
        report["complete"] and all(t["pass"] for t in report["turns"]),
        "task validation failed; retain full cost",
    )


def validated_attempts(report):
    """Re-price only complete runs with the same task, contract and budget."""
    tasks = list(batches(report["scenario"]))
    turns = report["turns"]
    require(
        report["complete"]
        and report["fixture"] == digest(tasks)
        and [t["label"] for t in turns] == [t[0] for t in tasks]
        and all(t["pass"] and t["answer_correct"] and t["attempts"] for t in turns),
        "partial or failed run (retain its cost separately)",
    )
    require(
        report["window"] == WINDOW
        and report["effort"] == "high"
        and report["model"] == MODEL
        and tuple(report["rates"]) == RATES[MODEL],
        "unexpected budget, effort, model, or rates",
    )
    rows = [r for t in turns for r in t["attempts"]]
    totals = aggregate(rows, report["rates"])
    require(
        totals == report["totals"]
        and totals["all"]["requests"] == len(rows)
        and all(
            r["model"] == MODEL and r["stream_complete"] and r["cache_wire"]["request"]
            for r in rows
        ),
        "unreconciled request or cost",
    )
    if report["scenario"] == "single":
        require(
            [t["label"] for t in turns if t["operations"]] == ["note-2", "note-5"]
            and all(t["operations"] == ["create"] for t in turns if t["operations"])
            and all(not t["children"] and not t["delegations"] for t in turns),
            "expected exactly two creation-only transactions in one session",
        )
        return rows
    require(
        any(
            "retire" in t["operations"]
            for t in turns
            if t["label"].startswith("audit-")
        )
        and any(r["input"] >= r["admission"]["soft"] > 0 for r in rows),
        "the audit did not exercise context pressure and retirement",
    )
    return rows


def compare(before, after):
    require(
        before["scenario"] == after["scenario"] in SCENARIOS
        and before["route"] == after["route"],
        "scenario or route changed",
    )
    a, b = map(validated_attempts, (before, after))
    require(
        a[0]["schema"] == b[0]["schema"]
        and a[0]["posture"] == b[0]["posture"] == "work",
        "the opening tool surface changed",
    )
    result = {
        "scenario": before["scenario"],
        "versions": [r["version"] for r in (before, after)],
    }
    for window in ("all", "after_first"):
        old, new = (r["totals"][window] for r in (before, after))
        result[window] = {
            "before": old,
            "after": new,
            "cost_change": new["cost"] / old["cost"] - 1,
            "hit_change": new["hit"] - old["hit"],
        }
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--live", action="store_true")
    mode.add_argument("--compare", type=Path, nargs=2, metavar=("BEFORE", "AFTER"))
    parser.add_argument("--bin", type=Path)
    parser.add_argument("--scenario", choices=SCENARIOS)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    if args.live:
        if not (args.bin and args.scenario and args.out):
            parser.error("--live requires --bin, --scenario and --out")
        run(args.bin.resolve(), args.scenario, args.out)
    else:
        if args.bin or args.scenario or args.out:
            parser.error("--compare only takes the two report paths")
        print(
            json.dumps(
                compare(*(json.loads(p.read_bytes()) for p in args.compare)), indent=2
            )
        )
