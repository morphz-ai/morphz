"""One isolated Desktop case per cold session. This file calls a paid endpoint only when run explicitly."""

import argparse
import json
import os
import subprocess
import tempfile
from pathlib import Path

from coding_harness_wire import CODE, install
from tool_profiles_wire import change_fixture_nodes
from work_cost import (
    RATES,
    TASKS,
    aggregate,
    clean_env,
    environment,
    has_receipts,
    measure,
    require,
    run_turn,
)

FILES = [
    "intake.txt",
    "phase-a61c.txt",
    "ship-644f.txt",
    "quality-e30a.txt",
    "close-85d2.txt",
    "last-7b35.txt",
]
VALUES = ["D28", "Y47", "R38", "T65", "H39", "B17"]
TASKS_LOCAL = {
    "chain": "从本机工作区的 intake.txt 开始，沿记录中的 next 路径逐份核对，直到 END。每份用一次 read，只看这条链，不扫描目录或执行命令。按顺序只回复各记录的签收码，用 | 连接。",
    "git": "请实际检查当前项目 Git 工作区。给出最近一次提交标题、唯一被修改的已跟踪文件、它改动前和改动后的一行正文、未跟踪文件名。按这个顺序用 | 连接，只回复这五项，不要修改文件。",
    "code": "请读取当前工作区的 tracked.txt，将其中的 orange-72 精确替换为 amber-95，保留其余内容和末尾换行。实际验证修改，并查看 Git 变更和最近提交，不要提交。只回复最近提交标题、改动前一行和改动后一行，用 | 连接。",
    "host": TASKS[1][1],
    "lookup": "查询当前可见的执行节点。只列出 iOS 手机的设备名和在线状态，用 | 连接，状态用英文。不要访问设备内容。",
}


def run(binary, model, case, dest, harness=None):
    require(not dest.exists(), "preserve previous attempts")
    require(case in TASKS_LOCAL and model in RATES, "unknown task or model")
    meta = {
        "case": case,
        "model": model,
        "version": subprocess.check_output([binary, "--version"], text=True).strip(),
        "pass": False,
    }
    with tempfile.TemporaryDirectory() as root:
        p = Path(root)
        work = p / "work"
        isolated = dict(
            clean_env(),
            HOME=root,
            MORPHZ_HOME=root,
            GIT_CONFIG_GLOBAL=os.devnull,
            GIT_CONFIG_NOSYSTEM="1",
            GIT_AUTHOR_DATE="2026-01-01T00:00:00Z",
            GIT_COMMITTER_DATE="2026-01-01T00:00:00Z",
        )
        with environment(binary, model, "registered", p, max_requests=15) as ev:
            meter, ipc, conn, api, sid = ev
            context = conn.execute(
                "SELECT context_id FROM sessions WHERE id=?", (sid,)
            ).fetchone()[0]
            if case == "chain":
                for i, f in enumerate(FILES):
                    (work / f).write_text(
                        "签收码="
                        + VALUES[i]
                        + "\nnext="
                        + (FILES + ["END"])[i + 1]
                        + "\n"
                    )

                def switch(q, row):
                    step = len(meter.rows)
                    if 2 <= step <= 5:
                        change_fixture_nodes(p / "eval.sqlite", step, context)

                meter.before_forward = switch
            if case == "lookup":
                change_fixture_nodes(p / "eval.sqlite", 2, context)
            if case in ["git", "code"]:

                def git(*args):
                    subprocess.run(
                        ["git", *args],
                        cwd=work,
                        env=isolated,
                        capture_output=True,
                        check=True,
                    )

                git("init", "-q")
                file = work / "tracked.txt"
                file.write_text("orange-72\n")
                git("add", file.name)
                git(
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@example.invalid",
                    "commit",
                    "-qm",
                    "anchor-391",
                )
                if case == "git":
                    file.write_text("teal-53\n")
                    (work / "note-87.txt").write_text("reference\n")
                else:
                    bound = install(binary, harness or CODE, p, api, isolated)
            msg = ipc(
                {
                    "id": "task-1",
                    "text": TASKS_LOCAL[case],
                    "posture": "work",
                    "code": case == "code",
                }
            )
            if case == "code":
                if harness:
                    # Override only the test harness binding, never unrelated
                    # application versions or message fields with the same value.
                    require(msg["activation"]["harness"]["id"] == bound["id"], "wrong harness id")
                    msg["activation"]["harness"]["version"] = bound["version"]
                require(msg["activation"]["harness"] == bound, "wrong harness")
            try:
                events, replies, wire, state = run_turn(ev, msg, timeout=360)
                rows = measure(events, wire, model)
                result = aggregate(rows, RATES[model])
                t = [o for k, o in events if k == "chat/tool_output"]
                actions = [o["tool_name"] + "/" + o["tool_status"] for o in t]
                reply = "".join(o.get("text", "") for o in replies).strip().strip("`")
                canonical = "|".join(field.strip() for field in reply.split("|"))
                receipt = "\n".join(
                    o.get("text", "") for o in t if o["tool_status"] == "success"
                )
                ok = len(replies) == 1
                if case == "chain":
                    ok = (
                        ok
                        and canonical == "|".join(VALUES)
                        and len(t) == 6
                        and all(
                            o["tool_name"] == "read"
                            and o["target_id"] == "target-default"
                            and value in o.get("text", "")
                            for o, value in zip(t, VALUES)
                        )
                    )
                if case == "git":
                    ok = (
                        ok
                        and canonical
                        == "anchor-391|tracked.txt|orange-72|teal-53|note-87.txt"
                        and all(x in receipt for x in canonical.split("|"))
                        and file.read_text() == "teal-53\n"
                    )
                if case == "code":
                    ok = (
                        ok
                        and file.read_text() == "amber-95\n"
                        and canonical == "anchor-391|orange-72|amber-95"
                        and all(
                            x in receipt
                            for x in ["anchor-391", "-orange-72", "+amber-95"]
                        )
                    )
                if case == "host":
                    ok = (
                        ok
                        and canonical == TASKS[1][2]
                        and has_receipts(state["observed"], TASKS[1][3])
                    )
                if case == "lookup":
                    ok = (
                        ok
                        and canonical == "phone|online"
                        and "mobile-ios-fixture" in receipt
                    )
                meta.update(
                    result,
                    rows=rows,
                    actions=actions,
                    reply=reply[:330],
                    separator_spaces=(canonical != reply),
                    outputs=[o.get("text", "")[:450] for o in t],
                    causes=[r["reason"] for r in rows],
                    **{"pass": ok},
                )
            except Exception as err:
                meta.update(
                    failure=type(err).__name__ + " " + str(err)[:160], wire=meter.rows
                )
                raise
            finally:
                dest.write_text(json.dumps(meta, ensure_ascii=False, indent=2))
    return meta


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--model", choices=sorted(RATES), required=True)
    parser.add_argument("--case", choices=sorted(TASKS_LOCAL), required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument(
        "--harness",
        type=Path,
        help="Corresponding old Code manifest for comparing a prior release",
    )
    args = parser.parse_args()
    require(
        args.case == "code" or not args.harness, "Only Code can be bound to a harness"
    )
    result = run(
        args.bin.resolve(),
        args.model,
        args.case,
        args.out.resolve(),
        args.harness.resolve() if args.harness else None,
    )
    print(
        json.dumps(
            {
                k: result[k]
                for k in ["version", "model", "case", "pass", "all", "causes"]
            }
        )
    )
    raise SystemExit(0 if result["pass"] else 1)
