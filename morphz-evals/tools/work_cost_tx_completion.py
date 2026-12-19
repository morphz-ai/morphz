"""Offline native transaction/return checks using Desktop IPC and disposable Runtime stores."""

import argparse
import json
import secrets
import sqlite3
import time
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import environment, require, run_turn
from work_cost_topology import MODEL, READ
from work_cost_wire import respond

TX = '(context-tx (base-version 0) (reason milestone) (create step_saved (note "initial planning done")))'


def tx(after=None, transaction=TX):
    args = {"transaction": transaction}
    if after is not None:
        args["on_success"] = after
    return "context_tx", args


def check(
    binary,
    name,
    plan,
    answer,
    *,
    posture="work",
    annotations="on",
    commits=1,
    restart=False,
):
    secret = secrets.token_hex(12)

    def script(handler, request, meta):
        step = len(handler.server.rows) - 1
        tools = {t["name"]: t for t in request["tools"]}
        meta["offered"] = (
            "on_success" in tools["context_tx"]["parameters"]["properties"]
        )
        body = json.dumps(request["input"])
        meta["saved"] = "initial planning done" in body
        next_step = plan[step] if step < len(plan) else "UNEXPECTED_REQUEST"
        if name == "steer":
            if step == 0:
                with sqlite3.connect(
                    (home / "eval.sqlite").as_uri() + "?mode=ro", uri=True
                ) as reader:
                    owner, generation = reader.execute(
                        "SELECT id,generation FROM threads LIMIT 1"
                    ).fetchone()
                correction["activation"] = {
                    "mode": "evaluate",
                    "input_destination": {
                        "kind": "thread",
                        "thread_id": owner,
                        "generation": generation,
                    },
                }
                api(f"sessions/{sid}/io/messages", correction)
            elif "STEER_REPLACE" not in body:
                next_step = "MISSED_CORRECTION"
        if next_step == "FILE_RESULT":
            next_step = secret if secret in body else "MISSING_FILE_RESULT"
        respond(handler, request, meta, step=next_step)

    with TemporaryDirectory() as tmp:
        home = Path(tmp)
        with environment(
            binary, MODEL, "registered", home, script, max_requests=6
        ) as env:
            meter, ipc, conn, api, sid = env
            (home / "work/ledger.txt").write_text(secret)
            if name == "steer":
                correction = ipc({"text": "STEER_REPLACE", "id": "steer-new"})
            msg = ipc(
                {
                    "text": "保存本阶段进展并完成指定工作",
                    "id": name,
                    "posture": posture,
                    "annotations": annotations,
                }
            )
            events, replies, wire, state = run_turn(env, msg, timeout=45)
            require(
                len(wire) == len(plan),
                f"{name}: {len(wire)} requests, expected {len(plan)}",
            )
            require(
                wire[0]["offered"] and wire[0]["posture"] == posture,
                name + ": missing offer",
            )
            require(
                state["maintenance"] == commits, name + ": missing or duplicate commit"
            )
            expected = (
                []
                if answer is None
                else [secret if answer == "FILE_RESULT" else answer]
            )
            require([r["text"] for r in replies] == expected, name + ": wrong answer")
            if name in ("dependent", "chained"):
                require(wire[1]["saved"], "committed Mind not visible to continuation")
                require(
                    len({row["cache_key"] for row in wire}) == 1,
                    "transaction broke cache routing",
                )
            calls = [p for k, p in events if k == "chat/assistant_call"]
            require(
                all(
                    "on_success" not in c["function"]["arguments"]
                    for p in calls
                    for c in p.get("tool_calls", [])
                ),
                name + ": control reached business tool",
            )

            def outcomes():
                return conn.execute("""SELECT rowid, topic, id, payload FROM events
                    WHERE topic IN ('chat/context_tx_committed','chat/tool_output','chat/reply',
                    'chat/no_reply','runtime/thread_terminal') ORDER BY rowid LIMIT 16""").fetchall()

            rows = outcomes()
            deliveries = [
                (i, k, json.loads(p))
                for i, k, _, p in rows
                if k in ("chat/reply", "chat/no_reply")
            ]
            require(
                len(deliveries) == 1
                and deliveries[0][1]
                == ("chat/no_reply" if answer is None else "chat/reply"),
                name + ": terminal outcome",
            )
            require(
                sum(k == "runtime/thread_terminal" for _, k, _, _ in rows) == 1,
                name + ": terminal count",
            )
            if isinstance(plan[-1], tuple) and "on_success" in plan[-1][1]:
                ci, _, _, _ = [
                    row for row in rows if row[1] == "chat/context_tx_committed"
                ][-1]
                ri, _, receipt, data = [
                    row
                    for row in rows
                    if row[1] == "chat/tool_output"
                    and json.loads(row[3])["tool_name"] == "context_tx"
                    and json.loads(row[3])["tool_status"] == "success"
                ][-1]
                di, _, delivered = deliveries[0]
                require(
                    ci < ri < di and json.loads(data)["tool_status"] == "success",
                    name + ": premature publication",
                )
                require(
                    len(calls) == len(plan) - (name == "repair")
                    and delivered["context_tx_receipt_id"] == receipt
                    and delivered["model_attempt_id"] == calls[-1]["model_attempt_id"],
                    name + ": original evidence",
                )
            else:
                require(
                    "context_tx_receipt_id" not in deliveries[0][2],
                    name + ": stale delivery",
                )
            if restart:
                meter.restart_runtime()
                require(
                    rows == outcomes() and len(meter.rows) == len(plan),
                    name + ": replayed after restart",
                )
            print(
                "PASS",
                name,
                len(wire),
                "requests,",
                commits,
                "commits,",
                len(replies),
                "replies",
                flush=True,
            )


def pending_child(binary):
    """Hold an attached child across the parent's commit, then release it on wait."""
    parent = iter(
        [
            (
                "schedule_tx",
                {
                    "group": {"policy": "all"},
                    "operations": [
                        {
                            "op": "spawn",
                            "client_id": "one",
                            "intent": "Count",
                            "lifetime": "attached",
                            "completion": {"required": True},
                        }
                    ],
                },
            ),
            tx({"reply": "premature"}),
            ("no_reply", {"mode": "wait", "wait_secs": 30}),
            "finished",
        ]
    )

    def answer(handler, request, meta):
        rows = handler.server.rows
        if meta["cache_key"] != rows[0]["cache_key"]:
            # Wait for the durable wait, not the provider emitting no_reply.
            # A child may otherwise legitimately settle before that commit.
            with sqlite3.connect(
                (Path(tmp) / "eval.sqlite").as_uri() + "?mode=ro", uri=True
            ) as reader:
                deadline = time.monotonic() + 25
                while not reader.execute(
                    "SELECT 1 FROM events WHERE topic='runtime/thread_waiting' LIMIT 1"
                ).fetchone():
                    require(
                        time.monotonic() < deadline, "parent did not wait after commit"
                    )
                    time.sleep(0.05)
            step = "child-done"
        else:
            step = next(parent, "UNEXPECTED")
        respond(handler, request, meta, step=step)

    with (
        TemporaryDirectory() as tmp,
        environment(
            binary, MODEL, "registered", Path(tmp), answer, max_requests=7
        ) as env,
    ):
        _, ipc, conn, _, _ = env
        _, replies, wire, state = run_turn(
            env,
            ipc({"text": "等待子任务完成", "id": "parent", "posture": "work"}),
            timeout=45,
        )
        require(
            state["maintenance"] == 1
            and len(wire) == 5
            and [p["text"] for p in replies] == ["finished"],
            "unfinished child lost",
        )
        require(
            conn.execute("""SELECT topic FROM events WHERE topic IN
            ('chat/context_tx_committed','runtime/thread_waiting','runtime/thread_result','chat/reply')
            ORDER BY rowid LIMIT 5""").fetchall()
            == [
                ("chat/context_tx_committed",),
                ("runtime/thread_waiting",),
                ("runtime/thread_result",),
                ("chat/reply",),
            ],
            "expected commit, wait, child result and one final answer",
        )
        print("PASS pending child", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", required=True, type=Path)
    binary = parser.parse_args().bin.resolve(strict=True)
    reply = tx({"reply": "保存成功"})
    silent = tx({"silent": True})
    check(binary, "answer", [reply], "保存成功", restart=True)
    check(binary, "chat", [reply], "保存成功", posture="chat", annotations="off")
    check(binary, "silent", [silent], None, restart=True)
    check(binary, "progress", [["开始整理", tx()], "已经完成"], "已经完成")
    check(binary, "dependent", [tx(), READ, "FILE_RESULT"], "FILE_RESULT")
    check(
        binary,
        "chained",
        [
            tx(),
            tx(
                {"reply": "保存成功"},
                "(context-tx (base-version 1) (reason milestone) (derive next (from step_saved) (fact next)))",
            ),
        ],
        "保存成功",
        commits=2,
    )
    for name, actions in [("joint", [tx(), READ]), ("reverse", [READ, tx()])]:
        check(binary, name, [actions, "FILE_RESULT"], "FILE_RESULT")
    check(binary, "after_read", [READ, reply], "保存成功")
    check(binary, "steer", [reply, "已改正"], "已改正", commits=0)
    check(
        binary,
        "failed",
        [tx({"reply": "不可发出"}, TX.replace("version 0", "version 999")), "请重试"],
        "请重试",
        commits=0,
    )
    check(binary, "retry", [tx({"silent": True}, "(invalid)"), reply], "保存成功")
    check(binary, "ambiguous", [[reply, READ], "需确认"], "需确认", commits=0)
    check(binary, "repair", [tx({"reply": " ", "silent": True}), reply], "保存成功")
    check(
        binary,
        "invalid",
        [tx({"reply": "不应发送", "silent": True}), "需确认"],
        "需确认",
        commits=0,
    )
    pending_child(binary)


if __name__ == "__main__":
    main()
