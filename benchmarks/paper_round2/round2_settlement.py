"""Independently join the 102 paid formal attempts and the four secondary cost records."""
from datetime import datetime
from pathlib import Path
import sys

from .formal_resume import ARMS, account, by_trial
from .paired_statistics import ledger_by_task
from .reconcile_live import fingerprint, lines, read, save
from .round2_results import observed


def execution_window(root):
    directory = root / "closure"
    f, = directory.glob("*/resources.jsonl")
    assert fingerprint(f) == (directory / "CHECKSUMS").read_text().split()[0]
    boot = int((directory / "window").read_text().splitlines()[0])
    observed_stop = int((directory / "stop-observed").read_text())
    assert boot < int((directory / "handoff-time").read_text()) < observed_stop
    # Cgroup counters are cumulative. Only keep the latest counter per sampled container.
    latest = {}
    peak = samples = errors = missing = 0
    disk = mem = first = last = None
    for row in lines(f):
        if "error" in row:
            errors += 1
            continue
        samples += 1
        first = first or row["epoch"]
        last = row["epoch"]
        disk = min(disk, row["free"]) if disk is not None else row["free"]
        mem = min(mem, row["available_kib"]) if mem is not None else row["available_kib"]
        total = 0
        for c in row["containers"]:
            if c.get("missing"):
                missing += 1
                continue
            total += c["memory"]
            name = c["name"].split("__")[0]
            if name.startswith(("p1-", "fix1-")):
                latest[name, c["id"]] = (c["cpu"]["usage_usec"], c["cpu"]["throttled_usec"])
        peak = max(peak, total)
    counts = {}
    for (name, _), (cpu, throttled) in latest.items():
        row = counts.setdefault(name, dict(cpu_usec=0, throttled_usec=0))
        row["cpu_usec"] += cpu
        row["throttled_usec"] += throttled
    return dict(boot=boot, stop_observed=observed_stop, cpu=8, ram_gib=32, hourly_estimate=2.616945,
                estimated_cny=round((observed_stop-boot)/3600*2.616945, 2),
                first_sample=first, last_sample=last, samples=samples, errors=errors, missing=missing,
                min_disk_gib=round(disk/2**30, 2), min_available_gib=round(mem/2**20, 2),
                peak_container_memory_gib=round(peak/2**30, 2), sampled_labels=counts,
                resources_sha256=fingerprint(f), closure_sha256=fingerprint(directory/"CHECKSUMS"))


def summarize(archive, root, docs):
    report = read(docs/"round2-me08.json")
    old = read(docs/"terminal-pause.json")["tasks"]
    data = read(root/"ledger.json")["tasks"]
    wire = {tag: entries for tag, entries in ledger_by_task(archive).items() if tag.startswith("p1-")}
    for folder in ("", "mediafix", "warranty", "wait470"):
        stream = by_trial(root/folder/"wire.jsonl")
        assert not wire.keys() & stream.keys()
        wire.update(stream)
    seen, paid = set(), set()

    def take(tag):
        rows = [r for r in wire[tag] if r["phase"] == "end"]
        for r in rows:
            assert r["id"] and r["id"] not in paid
            assert r["request"] and r["request"] not in seen
            seen.add(r["request"])
            paid.add(r["id"])
        return rows

    ordered = {}
    for key, row in report["tasks"].items():
        n = int(key)
        trial = dict(stage=row["stage"], maintenance=None)
        for a in ARMS:
            if a not in row:
                continue
            t = row[a]
            tag = t["label"]
            records = take(tag)
            assert account(records) == t["all_usage"]
            if key in old:
                stamp = old[key][a]
                begin = stamp["started"]
                elapsed = stamp["elapsed"]
            else:
                if tag.startswith("fix1-"):
                    folder = {24: "mediafix", 38: "mediafix", 39: "warranty", 52: "wait470"}[n]
                    stamp = read(root/folder/"evidence"/(tag+".json"))
                    begin = stamp["started_at"]
                    elapsed = (datetime.fromisoformat(stamp["finished_at"]) - datetime.fromisoformat(begin)).total_seconds()
                else:
                    stamp = data[key][a]
                    begin = stamp["start"]
                    elapsed = stamp["elapsed"]
                if a == "morphz" and t["events"]:
                    trial["maintenance"] = t["events"]["maintenance"]
            trial[a] = dict(requests=len(records), observed=bool(observed(t)),
                            passed=bool(observed(t) and t["score"] == 1),
                            charged=t["all_usage"]["weighted"], paired=t["usage"]["weighted"],
                            started=begin, elapsed=round(elapsed, 3),
                            reasoning=optional_sum(records, "reasoning"), write=optional_sum(records, "write"))
        ordered[n] = trial
    early = {}
    for rank, interrupted in report["interrupted"].items():
        rows = take(f"p1-{rank}-morphz")
        assert account(rows)["known"] == interrupted["usage"]
        early[int(rank)] = len(rows)
    assert len(paid) == len(seen)
    groups = {
        "previous": [k for k, v in ordered.items() if v["stage"] == "previous"],
        "continuation": [k for k, v in ordered.items() if v["stage"] == "continuation"],
        "formal": list(ordered),
    }
    if report["complete"]:
        assert len(paid) == sum(t["requests"] for t in report["formal"]["all_ended"].values()) + sum(early.values())
    summaries = {}
    for label, ranks in groups.items():
        valid = [n for n in ranks if all(a in ordered[n] and ordered[n][a]["observed"] for a in ARMS)]
        complete = [n for n in valid if all(ordered[n][a]["charged"] is not None for a in ARMS)]
        failed = [n for n in ranks if n not in valid]
        section = dict(pairs=len(valid), cost_pairs=len(complete), missing_or_pending=failed)
        for a in ARMS:
            attempts = [ordered[n][a] for n in ranks if a in ordered[n]]
            passes = sum(ordered[n][a]["passed"] for n in complete)
            total = sum(ordered[n][a]["paired"] for n in complete)
            charged = optional_sum(attempts, "charged")
            extra = 0
            if a == "morphz" and label != "previous":
                extra = report["interruptions_known"]["weighted"]
            section[a] = dict(passes=passes, paired=total,
                              per_success=total/passes if passes else None,
                              completed=sum(t["requests"] for t in attempts),
                              reasoning=optional_sum(attempts, "reasoning"), write=optional_sum(attempts, "write"),
                              attempt_seconds=round(sum(t["elapsed"] for t in attempts), 3),
                              spent_including_recovery=charged+extra if charged is not None else None,
                              spent_per_valid_success=(charged+extra)/passes if passes and charged is not None else None)
        summaries[label] = section
    return dict(complete=report["complete"], unique_responses=len(paid), window=execution_window(root),
                interrupted=early, tasks=ordered, groups=summaries)


def optional_sum(rows, name):
    values = [r.get(name) for r in rows]
    if any(x is None for x in values):
        return None
    return round(sum(values), 3)


def curve(tasks):
    """Display both systems at identical task boundaries, independent of worker completion order."""
    ranks = sorted(tasks)
    totals = {a: [0] for a in ARMS}
    for n in ranks:
        for a in ARMS:
            totals[a].append(totals[a][-1]+tasks[n][a]["charged"])
    hi = max(v[-1] for v in totals.values())
    unit = 5_000_000
    ticks = int(hi//unit)+1
    def x(i):
        return 72+868*i/len(ranks)
    def y(v):
        return 372-272*v/(ticks*unit)
    svg = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="1090" height="464" viewBox="0 0 1090 464" role="img">',
        '<title>ME-08 正式批次按题号顺序累计的加权用量</title>',
        '<rect width="1090" height="464" fill="#ffffff"/>',
        '<g font-family="PingFang SC, Microsoft YaHei, sans-serif" fill="#183047" font-size="15">',
        '<text x="30" y="38" font-size="23" font-weight="600">同题进度下的累计加权用量</text>',
        '<text x="30" y="68" fill="#42586e">单位为百万加权 token。每个点对应双方都完成的一题，包含失败作答和缺分作答。</text>',
    ]
    for t in range(ticks+1):
        z = y(t*unit)
        svg += [f'<path d="M72 {z:.1f} H940" stroke="#dce5ea"/>',
                f'<text x="55" y="{z+5:.1f}" text-anchor="end">{5*t}</text>']
    for i in [0, 10, 20, 30, 40, len(ranks)]:
        svg.append(f'<text x="{x(i):.1f}" y="399" text-anchor="middle">{i}</text>')
    if all(n in tasks for n in (13, 15, 17, 18)):
        left, right = x(ranks.index(13)), x(ranks.index(18)+1)
        svg += [
            f'<rect x="{left:.1f}" width="{right-left:.1f}" y="100" height="272" fill="#4467aa" opacity=".08"/>',
            f'<path d="M{(left+right)/2:.1f} 201 V120 H{right+12:.1f}" fill="none" stroke="#506998"/>',
            f'<text x="{right+20:.1f}" y="126" fill="#354f7d">第 13 至 18 题入组的五对任务，含第 15 题双侧评分超时</text>',
        ]
    for a, color, label in (("morphz", "#00685F", "Morphz"), ("codex", "#96430F", "Codex")):
        points = " ".join(f"{x(i):.1f},{y(v):.1f}" for i, v in enumerate(totals[a]))
        last = totals[a][-1]
        svg += [f'<polyline fill="none" stroke="{color}" stroke-width="3" points="{points}"/>',
                f'<text x="955" y="{y(last)+5:.1f}" fill="{color}" font-weight="600">{label} {last/1e6:.2f}</text>']
        for i, n in enumerate(ranks, 1):
            v = totals[a][i]
            svg.append(f'<circle cx="{x(i):.1f}" cy="{y(v):.1f}" r="2.5" fill="{color}">'
                       f'<title>第 {n} 题完成后，{label} 累计 {v:,.2f}</title></circle>')
    svg += ['<text x="30" y="441" fill="#42586e">横轴为按原题号递增的累计交付题数。各版本混合展示，预试、另列中断和独立诊断不计入曲线。</text>',
            '</g></svg>']
    return "\n".join(svg)+"\n"


def render(result):
    out = ["# ME-08 每成功题用量与总开销", "",
           f"按请求和上游响应分别核对，共 {result['unique_responses']:,} 个不同响应，"
           "覆盖正式作答、图片中断和提前收卷。未重复计入复用的 Codex 对照。", "",
           "![累计加权用量](round2-usage.svg)", "",
           "## 同题成本与实际运行开销", "",
           "| 范围 | 系统 | 用量完整的有效配对 | 通过 | 该组全部题加权 | 每成功题 | 含缺分与恢复的加权 | 含缺分与恢复每成功题 |",
           "|---|---|---:|---:|---:|---:|---:|---:|"]
    for k, label in (("previous", "原断点"), ("continuation", "续跑"), ("formal", "全轮")):
        g = result["groups"][k]
        for a, name in zip(ARMS, ("Morphz", "Codex")):
            v = g[a]
            out.append(f"| {label} | {name} | {g['cost_pairs']} | {v['passes']} | {v['paired']:,.2f} | "
                       f"{v['per_success']:,.2f} | {v['spent_including_recovery']:,.2f} | "
                       f"{v['spent_per_valid_success']:,.2f} |")
    out += ["", "前两列加权指标包含配对中所有得零的作答。最后两列另含第 15 题双侧评分超时的开销、"
            "正式恢复探测，以及 Morphz 第 24、38、39 题中断和第 52 题提前收卷。"
            "各自按正式有效通过数作分母。加权单位为未命中输入加命中输入的 0.05 倍，再加输出的 5 倍。"
            "模型实际单价与账户扣款未知，不能当作实付金额。预试、四题定向验证、后台命令诊断单独列示。", "",
            "## 正式作答时长和计量覆盖", ""]
    for a, name in zip(ARMS, ("Morphz", "Codex")):
        v = result["groups"]["formal"][a]
        reasoning = f"{v['reasoning']:,}" if v["reasoning"] is not None else "未知"
        write = f"{v['write']:,}" if v["write"] is not None else "未知"
        out.append(f"- {name} 的 51 次作答共 {v['completed']:,} 笔请求，输出中已含推理量 {reasoning}，"
                   f"缓存写入量为{write}。从环境启动到评分结束逐次合计 {v['attempt_seconds']/3600:.2f} 小时。")
    w = result["window"]
    out += ["", "时长含任务间并行重叠，不能直接按这个总时长计算云机费用。曲线按每题交付边界累计，"
            "不代表并行运行的时间轴。逐笔维护、重启和回查应按各实验原有时间线解释。", "",
            "## 东京执行节点", "",
            f"最后一次启动从北京时间 12 月 27 日 22:07 至 28 日 08:14 确认节省停机，"
            f"约 {(w['stop_observed']-w['boot'])/3600:.2f} 小时。按原 8 核报价每小时 {w['hourly_estimate']} 元，"
            f"该窗口估算 {w['estimated_cny']:.2f} 元，包含诊断、构建和收尾。此前时段另见[断点估算](STATUS.md)。"
            "这是按启动时间与停机确认时点计算的估值，不含流量及持续保留的磁盘等费用，实付未知。", "",
            f"续跑阶段宿主采样 {w['samples']:,} 次，采样失败 {w['errors']} 次，"
            f"容器条目缺失 {w['missing']} 次。观测到的最少可用内存为 {w['min_available_gib']:.2f} GiB，"
            f"最少剩余磁盘为 {w['min_disk_gib']:.2f} GiB。采样间隔约 15 秒，可能漏掉瞬时峰值。"
            "逐标签 CPU 计数取各容器最后一次可读值再相加，覆盖尝试及其评分容器，"
            "同名的环境启动失败与恢复可能归在同一标签。", "",
            "[逐题汇总](round2-usage.json) · [正确率与分版本计量](round2-me08.md) · [任务动作](continuation-actions.md)", ""]
    return "\n".join(out)


if __name__ == "__main__":
    archive, root, docs = map(Path, sys.argv[1:])
    report = summarize(archive, root, docs)
    assert report["complete"] and all(t[a]["charged"] is not None for t in report["tasks"].values() for a in ARMS)
    save(docs/"round2-usage.json", report)
    (docs/"round2-usage.md").write_text(render(report))
    (docs/"round2-usage.svg").write_text(curve(report["tasks"]))
