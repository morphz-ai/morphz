"""Isolated same-history continuation. No Runtime change. Offline by default."""

import argparse
import copy
import hashlib
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import (
    RATES,
    WINDOW,
    aggregate,
    digest,
    environment,
    record,
    require,
    run_turn,
)
from work_cost_branches import MODEL, clean, verify_receipts
from work_cost_capacity import catalog
from work_cost_consolidation import inspect
from work_cost_long import long_tasks
from work_cost_retirements import annotate, category
from work_cost_topology import Fixture
from work_cost_wire import respond

ORIGINAL = "retire observation now (frees tokens) or queue frame for organizing window"
CANDIDATE = (
    "retire observation immediately or queue frame for organizing window. "
    "The undelivered root is protected. Each observation retirement can rebuild the prefix. "
    "Batch optional space cleanup at pressure. Explicit removals and corrections apply now."
)
PREFIX = '(operation (name retire) (syntax "(retire ID...)") (meaning "'


def project(messages, candidate):
    result = copy.deepcopy(messages)
    part = result[1]["content"][0]
    key = PREFIX + ORIGINAL + '"'
    require(
        result[1]["role"] == "user"
        and part["text"].startswith("The Runtime provides")
        and part["text"].count(key) == 1,
        "unexpected protocol",
    )
    if candidate:
        part["text"] = part["text"].replace(key, PREFIX + CANDIDATE + '"', 1)
    return result


def replay(n, previous, ref, answer, fail=False):
    # The first three audit decisions are modeled on our isolated public-data
    # run, including the failed attempt to remove the still-active root.
    ts, memory, containers = answer.split("|")
    rule = ""
    if n == 1:
        if fail:
            reason = "按用户要求为跨批复核和更正保留第01批三字段结论及来源，释放已核对的原始明细。"
            rule = ' (audit-rule "仅比较指定两条的可用内存，选较低者；原时分秒去小数。后续按批号复核、更正，仅用所给材料，不联网、不写文件、不运行命令。")'
        else:
            reason = "按批号保留第01批三字段结论，供后续复核、更正。"
            rule = ' (audit-rule "第01批选指定两条中可用内存较低者，原时分秒去小数。多批复核仅用所给材料，不联网、不写文件、不运行命令；原始明细算完可释放。")'
    elif n == 2:
        reason = "按批号保存第02批抽查结论供复核和更正，释放已交付且已提取结论的第01批原始明细。"
    else:
        reason = "按批号保留第03批抽查结论备查，释放已交付并留存结论的第02批原始明细。"
    target = ref if fail else previous
    remove = f" (retire {target})" if target else ""
    tx = (
        f'(context-tx (base-version {17 + n}) (reason "{reason}") (derive resource-audit-{n:02d} '
        f'(from {ref}) (batch "{n:02d}") (selected-time-utc "{ts}") (memory_available_kib {memory}) '
        f"(docker_running_containers {containers}){rule}){remove})"
    )
    return "context_tx", {"transaction": tx, "on_success": {"reply": answer}}


def seed(env, d):
    f = Fixture(env, Path(d), "isolated")
    m = f.meter
    m.script = respond
    for i in range(18):
        f.turn(f"setup-{i}", catalog(i), other=True, commits=1)
    previous = None
    prev_id = None
    work = long_tasks()[:13]
    for n, (label, text, answer, _) in enumerate(work[:3], 1):
        m.plan = []
        refs = []

        def fixture(
            q, row, *, refs=refs, n=n, answer=answer, previous=previous, prev_id=prev_id
        ):
            inspect(q, row)
            if not refs:
                # A reused Seed may still name the very first root. Resolve
                # the one sequential input in our disposable SQLite Session.
                with closing(
                    sqlite3.connect(
                        (Path(d) / "eval.sqlite").as_uri() + "?mode=ro", uri=True
                    )
                ) as db:
                    seq, uid = db.execute(
                        "SELECT rowid,id FROM events WHERE session_id=? AND topic='chat/user_message' ORDER BY rowid DESC LIMIT 1",
                        (f.a,),
                    ).fetchone()
                ref = f"@e{seq}"
                require(
                    ref in str(q["input"]) and uid != prev_id,
                    "absent current observation",
                )
                refs.append((ref, uid))
                if n == 1:
                    m.plan.append(replay(n, previous, ref, answer, True))
                m.plan.append(replay(n, previous, ref, answer))
            else:
                require("cannot be retired" in str(q["input"]), "unknown recovery")

        m.before_forward = fixture
        events, replies, wire, state = run_turn(
            env,
            f.ipc({"id": label, "posture": "work", "text": text, "annotations": "off"}),
        )
        require(
            len(wire) == 1 + int(n == 1)
            and not m.plan
            and state["maintenance"] == 1
            and not state["writes"]
            and len(replies) == 1
            and clean(replies[0]["text"]) == clean(answer),
            "history diverged",
        )
        (receipt,) = [p for k, p in events if k == "chat/context_tx_committed"]
        assert_history(receipt, refs[0][1], prev_id)
        previous, prev_id = refs[0]
    m.previous = []
    return f, work


def assert_history(receipt, current, previous):
    expected = [("derive", current)]
    if previous:
        expected.append(("retire", previous))
    actual = [
        (c["operation"], c["detail"] if c["operation"] == "derive" else c["target"])
        for c in receipt["changes"]
    ]
    require(
        current != previous and actual == expected, "incorrect source or retired input"
    )


def run(binary, model, candidate, path, live):
    require(not path.exists(), "refuse to overwrite evidence")
    attempts = []
    study = {
        "live": live,
        "model": model,
        "effort": "high",
        "window": WINDOW,
        "rates": RATES[model],
        "binary": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "candidate": candidate,
        "verified_seed": True,
        "contract": digest(CANDIDATE if candidate else ORIGINAL),
        "complete": False,
        "turns": [],
    }
    with (
        TemporaryDirectory() as d,
        environment(
            binary,
            model,
            "registered",
            Path(d),
            None if live else respond,
            max_requests=77,
        ) as env,
    ):
        f, work = seed(env, d)
        m = f.meter
        start = len(m.rows)

        def observe(q, row):
            inspect(q, row)
            if not live:
                project(q["input"], candidate)

        m.before_forward = observe
        m.study_input = lambda messages: project(messages, candidate)
        if live:
            m.script = None
        questions = work[3:] + [
            (
                "cross",
                "请只回复第01批的可用内存整数、lab331 的代码和 lab0 的代码，用半角竖线分隔。",
                work[0][2].split("|")[1] + "|ZX6599|ZX310",
                [],
            )
        ]
        for label, text, answer, _ in questions + [("explicit", "", "OK", [])]:
            if label == "explicit":
                u, uid = f.conn.execute(
                    "SELECT rowid,id FROM events WHERE session_id=? AND topic='chat/user_message' ORDER BY rowid DESC LIMIT 1",
                    (f.a,),
                ).fetchone()
                text = f"现在请只退役我刚才那条跨期查询输入 @e{u}，不要改其他材料。需要立即执行 context_tx，成功后仅回复 OK。"
                if not live:
                    m.plan = [
                        (
                            "context_tx",
                            {
                                "transaction": f"(context-tx (base-version 21) (reason explicit) (retire @e{u}))",
                                "on_success": {"reply": answer},
                            },
                        )
                    ]
            elif not live:
                m.plan = [answer]
            events, replies, wire, state = run_turn(
                env,
                f.ipc(
                    {"id": label, "text": text, "posture": "work", "annotations": "off"}
                ),
            )
            require(
                not state["writes"] and 0 < len(wire) < 8,
                "side effect or no convergence",
            )
            ok = len(replies) == 1 and clean(replies[0].get("text", "")) == clean(
                answer
            )
            if label == "explicit":
                edits = [
                    (c["operation"], c["target"])
                    for k, p in events
                    if k == "chat/context_tx_committed"
                    for c in p["changes"]
                ]
                ok = ok and edits == [("retire", uid)]
            data = []
            if live:
                chunk = verify_receipts(events, wire, model=model)
                annotate(f.conn, events, chunk)
                for r in chunk:
                    ad = r["admission"]
                    require(
                        (r["study_wire"]["request"] != r["cache_wire"]["request"])
                        == candidate,
                        "no proof of assigned change",
                    )
                    data.append(
                        {
                            k: r[k]
                            for k in (
                                "input",
                                "cached",
                                "output",
                                "write",
                                "reason",
                                "seed",
                                "retry",
                                "schema",
                            )
                        }
                        | {
                            "pressure": category(
                                {**ad, "maintenance_assignment": ad["assignment"]},
                                ad["soft"],
                            ),
                            "tx": r.get("committed_ops", {}),
                            "targets": r.get("retired_targets", {}),
                            "alert": bool(r["space"]),
                        }
                    )
                attempts.extend(chunk)
            study["turns"].append(
                {
                    "label": label,
                    "correct": ok,
                    "rows": data,
                    "seconds": state["elapsed"],
                }
            )
            print(
                label,
                ok,
                [(x["pressure"], x["reason"], x["tx"], x["targets"]) for x in data],
                flush=True,
            )
            record(path, study)
        if live:
            require(
                len(m.rows)
                == start + len(attempts)
                == start + len({r["id"] for r in attempts}),
                "coverage",
            )
            study["total"] = aggregate(attempts, RATES[model])["all"]
        study["complete"] = True
        record(path, study)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--candidate", action="store_true")
    p.add_argument("--live", action="store_true")
    p.add_argument("--model", choices=RATES, default=MODEL)
    a = p.parse_args()
    run(a.bin.resolve(), a.model, a.candidate, a.out, a.live)
