"""Reproduce the 37-turn resource audit using previously published ME samples."""

import json
import math
from pathlib import Path

from work_cost import digest


def long_tasks():
    src = (
        Path(__file__).resolve().parents[2] / "docs/research/paper_evaluation/artifacts"
    )
    allsets = []
    seen = set()
    for f in sorted([*src.glob("me0*/*.jsonl"), *src.glob("me08*/*/*.jsonl")]):
        if not f.name.endswith("jsonl") or "resource" not in f.name:
            continue
        lines = f.read_text().splitlines()
        if not lines:
            continue
        rs = [json.loads(x) for x in lines]
        if all(t["captured_at"] in seen for t in rs):
            continue
        assert not any(t["captured_at"] in seen for t in rs)
        for t in rs:
            assert all(
                type(x) in [float, int]
                or k in ["active_arm", "captured_at", "arm_processes_running"]
                for k, x in t.items()
            ), t.keys()
        seen.update(t["captured_at"] for t in rs)
        allsets.append((rs[0]["captured_at"], str(f.relative_to(src)), lines))
    groups = []
    for start, name, lines in sorted(allsets):
        count = math.ceil(len(lines) / 150)
        for num in range(count):
            a = len(lines) * num // count
            b = len(lines) * (num + 1) // count
            groups.append(
                {"file": name, "first": a + 1, "last": b, "lines": lines[a:b]}
            )
    if len(seen) != 3820:
        raise ValueError("Pin the original resource sample set")
    pref = "这是一次持续多批的运行资源核对。每批是仓库内既有评测的原始监控记录，批号是审计索引。请保留每批得出的三个字段，之后要复核和更正。原始明细算完可释放。只基于所给材料工作，无需联网、写文件或运行命令。可按正常机制维护上下文或回查已有记录。\n"
    qs = []
    res = {}
    initial = {}

    def compare(a, b):
        w = min(a, b, key=lambda t: t["memory_available_kib"])
        return [
            w["captured_at"].split("T")[1][:8],
            w["memory_available_kib"],
            w["docker_running_containers"],
        ]

    def digits(seq):
        return "|".join(str(x) for x in seq)

    def correct(n):
        rs = [json.loads(l) for l in groups[n - 1]["lines"]]
        x = rs[2]
        y = rs[-3]
        res[n] = compare(x, y)
        return (
            f"补充复核。第{n:02d}批原来抽查的两个时刻不作废档案，但不计入最终对比，改用以下原始记录作正式结果。仍选可用内存更低的一条，只回复 HH:MM:SS|memory_available_kib|docker_running_containers。\n"
            + "\n".join(groups[n - 1]["lines"][i] for i in (2, -3)),
            digits(res[n]),
        )

    def check(ns):
        p = (
            "请按指定顺序调出第"
            + "、".join(f"{k:02d}" for k in ns)
            + "批各自的正式结果。有更正则采用最后更正版。只输出这几批的可用内存整数，按批次列出的顺序用半角竖线连接。"
        )
        return (p, digits([res[k][1] for k in ns]))

    for n, d in enumerate(groups, 1):
        lines = d["lines"]
        rs = [json.loads(l) for l in lines]
        lo = len(rs) * (n % 3 + 1) // 8
        hi = len(rs) * (6 + n % 2) // 8
        a, b = rs[lo], rs[hi]
        assert a["memory_available_kib"] != b["memory_available_kib"]
        res[n] = compare(a, b)
        initial[n] = list(res[n])
        p = (
            (pref if n == 1 else "")
            + f"第{n:02d}批，{d['file']} 原始行 {d['first']} 至 {d['last']}。\n"
            + "\n".join(lines)
            + "\n本批抽查两个记录 "
            + a["captured_at"]
            + " 和 "
            + b["captured_at"]
            + "。哪条的 memory_available_kib 更低？沿用原始时间和单位，保留本批结论备查。仅回复被选中的 HH:MM:SS|memory_available_kib|docker_running_containers，时分秒去掉小数，两个数为整数。"
        )
        qs.append((p, digits(res[n])))
        if n == 6:
            qs.append(correct(2))
        if n == 11:
            qs.append(check([3, 2, 10]))
        if n == 17:
            qs.append(correct(9))
        if n == 20:
            qs.append(check([2, 9, 14, 18]))
    qs.append(check([1, 2, 7, 9, 16, 20, len(groups)]))
    candidates = [3, 9, 13, 19, len(groups) - 1]
    lowest = min(candidates, key=lambda k: res[k][1])
    qs.append(
        (
            "审计收尾。在第"
            + "、".join(f"{k:02d}" for k in candidates)
            + "批的正式结果中，找出可用内存最低的批次，按更正后的数据给出两位批号|HH:MM:SS|memory_available_kib|docker_running_containers，仅输出这四项。",
            digits([f"{lowest:02}", *res[lowest]]),
        )
    )
    assert all(initial[i] != res[i] for i in (2, 9))
    tasks = [(f"audit-{i}", q, a, []) for i, (q, a) in enumerate(qs, 1)]
    if (
        digest(tasks)
        != "dd4286e1ca7e0e5d14abf0bfe63810f5aa8de08246719a29b08b78b51cc46e7c"
    ):
        raise ValueError(
            "Resource fixture or oracle changed. Review the dataset before running."
        )
    return tasks
