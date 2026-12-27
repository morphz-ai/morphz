"""Decompose the same-task usage gap on the continuation binary without additional calls."""
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from statistics import median
import sys

from .ecs_resume import REVISION
from .reconcile_live import read, lines, save, total
from .paired_statistics import ledger_by_task, wire_signature
from .terminal_results import ARMS, label


def pool(items):
    def total(k):
        return sum(r[k] for r in items)
    inp, hits, output = map(total, ("input", "cached", "output"))
    n = total("requests")
    u = dict(requests=n, input=inp, cached=hits, uncached=inp-hits, output=output,
             reasoning=total("reasoning"), hit=hits/inp, input_per_request=inp/n,
             uncached_per_request=(inp-hits)/n, output_per_request=output/n,
             weighted=round(inp-.95*hits+5*output, 2))
    assert u["weighted"] == round(total("weighted"), 2)
    return u


def components(m, c):
    gap = round(m["weighted"] - c["weighted"], 2)
    delta = {key: round((m[key]-c[key])*weight, 2)
             for key, weight in (("uncached", 1), ("cached", .05), ("output", 5))}
    assert round(sum(delta.values()), 2) == gap
    return dict(gap=gap, components=delta,
                fractions={k: v/gap if gap else None for k,v in delta.items()})


def phases(m, doc, trials):
    wire = ledger_by_task(m)
    grouped = defaultdict(list)
    tool_counts = defaultdict(Counter)
    gaps = []
    for task in doc["tasks"]:
        starts = []
        for arm in ARMS:
            k = label(task["rank"], arm)
            events = sorted(wire[k], key=lambda r: (r["started"], r["ordinal"]))
            assert wire_signature(events) == trials[k]["wire_signature"]
            archived = m/"analysis"/"harbor-evidence"/"receipts"/(k+".jsonl")
            tools = {r["id"]:len(r["tools"]) for r in lines(archived)}
            assert len(tools) == len(events)
            tool_counts[arm].update(tools[r["id"]] for r in events)
            grouped["first",arm].append(events[0])
            grouped["later",arm].extend(events[1:])
            starts.append(events[0]["input"])
        gaps.append(starts[0]-starts[1])
        task["first_input"] = starts
    result = dict(first_difference_range=[min(gaps), max(gaps)],
                  first_longer=sum(g>0 for g in gaps), top_level_tool_counts=tool_counts)
    for stage in ("first", "later"):
        scores = [pool([total(grouped[stage,arm])]) for arm in ARMS]
        gap = components(*scores)["gap"]
        result[stage] = dict(zip(ARMS,scores), gap=gap,
                             share=gap/doc["all"]["gap"] if doc["all"]["gap"] else None)
    for arm in ARMS:
        assert round(sum(result[s][arm]["weighted"] for s in ("first","later")),2) == doc["all"][arm]["weighted"]
    return result


def calculate(a, plan, ranks):
    usage = read(a / "snapshot.json")["ecs"]
    trials = read(a / "ecs.json")["trials"]
    checks = read(a / "comparison.json")["verified"]
    projected = defaultdict(list)
    for tag, *event in lines(a / "ecs.usage.jsonl"):
        projected[tag].append(event)
    reasons = defaultdict(Counter)
    details = []
    assert len(ranks) == len(set(ranks))
    for n in sorted(ranks):
        job = plan["jobs"][n-1]
        assert job["rank"] == n and not job["missing"] and n not in (1, 3, 7, 53)
        left, right = [label(n, arm) for arm in ARMS]
        x, y = trials[left], trials[right]
        assert x["launch"].endswith(REVISION + ")")
        assert x["task_checksum"] == y["task_checksum"] and x["task_checksum"]
        assert x["evidence"]["agent/instruction.md"] == y["evidence"]["agent/instruction.md"]
        for k in (left, right):
            assert checks[k]["binary"] and checks[k]["meter"]
        m, c = [pool([usage[k]]) for k in (left, right)]
        events = projected[left]
        matches = (len(events) == m["requests"] and
                   [sum(e[i] for e in events) for i in range(4, 8)] ==
                   [m[k] for k in ("input", "cached", "output", "reasoning")])
        if matches:
            for _, why, warn, _, inp, cached, *_ in events:
                diff = inp - cached
                reasons[why or "unknown"].update(
                    requests=1, input=inp, uncached=diff, warnings=int(warn),
                    above_8192=int(diff>8192), uncached_above_8192=diff if diff>8192 else 0)
        def score(t):
            return int(t["reward"]) if t["valid"] and not t["error"] and t["reward"] in (0, 1) else None
        details.append(dict(rank=n, task=job["task"], scores=[score(x), score(y)],
                            morphz=m, codex=c, projection_counts_checked=matches,
                            gap=round(m["weighted"]-c["weighted"], 2), ratio=m["weighted"]/c["weighted"]))
    def summarize(rows):
        if not rows:
            return None
        m, c = [pool([r[k] for r in rows]) for k in ARMS]
        success = [sum(r["scores"][i] == 1 for r in rows) for i in range(2)]
        return dict(pairs=len(rows), passed=success, morphz=m, codex=c,
                    ratio=m["weighted"]/c["weighted"], **components(m, c))
    ordered = sorted(details, key=lambda r: -r["gap"])
    return dict(commit=REVISION, tasks=details, all=summarize(details),
                median_ratio=median(r["ratio"] for r in details),
                more=sum(r["gap"] > 0 for r in details),
                valid_only=summarize([r for r in details if None not in r["scores"]]),
                both_pass=summarize([r for r in details if r["scores"] == [1, 1]]),
                without_staging_error=summarize([r for r in details if r["rank"] != 61]),
                top_three=[r["rank"] for r in ordered[:3]], without_top_three=summarize(ordered[3:]),
                projection=reasons)


def render(doc, name, stamp):
    all_pairs = doc["all"]
    m, c = [all_pairs[k] for k in ARMS]
    title = "早间 22 对快照" if name == "cost-22" else "续版完整批次"
    rows = [f"# ME-08 用量拆解 · {title}", "",
            f'北京时间 {stamp}。仅含 Morphz `35985f3ae` 与 Codex CLI 0.180.0 的同题配对。'
            '两边均为 `gpt-6.3-astra / high`。预试、首版、无模型调用的启动异常不计入。',
            "",f'原始通过数为 {all_pairs["passed"][0]} 对 {all_pairs["passed"][1]}，共 {all_pairs["pairs"]} 对。'
            f'按合计用量算，Morphz 为 Codex 的 **{all_pairs["ratio"]:.2f} 倍**。'
            f'逐题倍数的中位数为 {doc["median_ratio"]:.2f}，其中 {doc["more"]} 题 Morphz 用量更高。'
            '加权单位按照未命中输入、命中输入和输出分别乘以 1、0.05 和 5。推理已包含在输出中。'
            '实际计费、折扣和缓存写入单价未知。', "",
            "| 指标 | Morphz | Codex | 倍数 |", "|---|---:|---:|---:|"]
    for k, caption in [("requests","请求次数"), ("input","总输入"), ("input_per_request","每请求输入"),
                       ("hit","缓存命中率"), ("uncached","未命中输入"), ("uncached_per_request","每请求未命中输入"),
                       ("cached","命中输入"), ("output","输出"), ("reasoning","其中推理"), ("weighted","加权单位")]:
        fmt = ".2%" if k == "hit" else ",.2f" if k == "weighted" else ",.0f"
        times = f"{m[k]/c[k]:.2f}" if k != "hit" and c[k] else "—"
        rows.append(f"| {caption} | {m[k]:{fmt}} | {c[k]:{fmt}} | {times} |")
    p=doc["phases"]
    low, high=p["first_difference_range"]
    rows += ["", "## 首次输入和后续输入", "",
             f'按每题各端的请求开始时间排序。{p["first_longer"]} 题的 Morphz 首次输入更长，'
             f'逐题首次输入差为 {low:,} 至 {high:,} tokens。', "",
             "| 阶段 | 系统 | 请求数 | 平均输入 | 未命中输入合计 | 加权单位 |",
             "|---|---|---:|---:|---:|---:|"]
    for k, title in (("first", "每题首笔"), ("later", "后续")):
        for arm in ARMS:
            r=p[k][arm]
            rows.append(f'| {title} | {arm} | {r["requests"]:,} | {r["input_per_request"]:,.1f} | '
                        f'{r["uncached"]:,} | {r["weighted"]:,.2f} |')
    if p["first"]["share"] is not None:
        rows+=["",f'首笔加权差额 {p["first"]["gap"]:,.2f}，占总差额 {p["first"]["share"]:.2%}。'
               '首笔中的固定内容可能在后续请求中反复出现，不能据此估算删掉这些内容能节省多少。']
    if set(p["top_level_tool_counts"]["morphz"]) == {47} and set(p["top_level_tool_counts"]["codex"]) == {0}:
        rows+=["","记录中的请求顶层 `tools` 数组，Morphz 每次有 47 项，Codex 为空或缺省。"
               "两套原生客户端都能操作执行环境。数组长度不代表可用工具总数，也无法据此拆出工具说明的 token 数。"]
    rows += ["", "## 差额从哪里来", "", "| 组成 | 加权差额 | 占差额 |", "|---|---:|---:|"]
    for key, txt in [("uncached","未命中输入"), ("cached","命中输入"), ("output","输出")]:
        pct = all_pairs["fractions"][key]
        share = f"{pct:.1%}" if pct is not None else "—"
        rows.append(f'| {txt} | {all_pairs["components"][key]:,.2f} | {share} |')
    rows += ["", "### 换一个题集再看", ""]
    for key, txt in [("valid_only","只看双侧均有有效分的题"), ("both_pass","只看两边均通过的题"), ("without_staging_error","去掉第 61 题的评分权限异常"),
                     ("without_top_three", "去掉差额最大的三题（第 " + "、".join(map(str,doc["top_three"])) + " 题）")]:
        z = doc[key]
        if z:
            rows.append(f'- {txt}，余 {z["pairs"]} 对，合计倍数为 {z["ratio"]:.2f}。')
    rows += ["","合计用量保留每次正式作答的消耗，缺分不补零。这些分组是事后描述，不能用于选择主结果。", "", "### Morphz 上下文回执", "",
             "用量核对按每题请求数、输入、命中、输出及推理量进行。请求摘要的逐笔核验见[投影统计](projection-coverage.json)。"
             " `reuse` 表示 Runtime 延用了上下文。未命中输入也包含新加入的内容，不能一概归为缓存失效。", "",
             "| 原因 | 请求数 | 未命中输入 | 其中单次未命中超过 8,192 的请求数 | 这些请求的未命中输入 |",
             "|---|---:|---:|---:|---:|"]
    for k, z in sorted(doc["projection"].items()):
        rows.append(f'| {k} | {z["requests"]:,} | {z["uncached"]:,} | {z["above_8192"]:,} | {z["uncached_above_8192"]:,} |')
    rows += ["",f'总量核对覆盖 {sum(r["projection_counts_checked"] for r in doc["tasks"])} 对中的 Morphz 端。'
             '8,192 只用于描述高输入的请求。', "", "## 按加权差额排序", "",
             "| 题号 | 任务 | 原始分（M / C） | 请求（M / C） | Morphz | Codex | 倍数 | 加权差额 |",
             "|---:|---|---:|---:|---:|---:|---:|---:|"]
    for r in sorted(doc["tasks"],key=lambda r:-r["gap"]):
        l, h = [r[k] for k in ARMS]
        score = " / ".join("缺失" if x is None else str(x) for x in r["scores"])
        rows.append(f'| {r["rank"]} | {r["task"]} | {score} | {l["requests"]} / {h["requests"]} | '
                    f'{l["weighted"]:,.2f} | {h["weighted"]:,.2f} | {r["ratio"]:.2f} | {r["gap"]:,.2f} |')
    rows += ["", f"[逐题数据]({name}.json) · [方法和已知限制](README.md)", ""]
    return "\n".join(rows)


def build(m, d, *, morning=False):
    a = m/"analysis"
    if morning:
        a = a/"morning22"
    name = "cost-22" if morning else "terminal-costs"
    trials = read(a/"ecs.json")["trials"]
    plan = read(d/"paired.lock.json")
    ranks = [j["rank"] for j in plan["jobs"] if not j["missing"] and j["rank"] not in (1, 3, 7)
             and all(trials.get(label(j["rank"], arm), {}).get("finished") for arm in ARMS)]
    assert len(ranks) == (22 if morning else 50)
    doc = calculate(a, plan, ranks)
    doc["phases"] = phases(m, doc, trials)
    doc["as_of"] = read(a/"snapshot.json")["at"]
    stamp = datetime.fromisoformat(doc["as_of"]).astimezone(timezone(timedelta(hours=8)))
    save(d/(name+".json"),doc)
    (d/(name+".md")).write_text(render(doc, name, stamp.strftime("%Y-%m-%d %H:%M")))


if __name__ == "__main__":
    build(Path(sys.argv[1]), Path(sys.argv[2]), morning=sys.argv[3:] == ["--morning"])
