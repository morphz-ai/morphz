"""Join post-pause Morphz activity to its own wire ledger, excluding superseded attempts."""
from collections import Counter
from pathlib import Path
import sys

from .background_results import intervals
from .formal_resume import account, by_trial
from .reconcile_live import fingerprint, read, save


def activity(steps, task, records, shapes):
    events = task["events"]
    assert events["verified"]
    assert steps["count"] == events["count"] == task["usage"]["known"]["count"]
    assert account(records) == task["usage"]
    assert len(steps["recall"]) == events["selected"].get("recall", 0)
    recalls = steps["recall"]
    commands = steps["commands"]
    groups = Counter(c["group"] for c in commands if c["group"] is not None)
    read_summary = events["reads"]
    result = dict(requests=len(records), recalls=len(recalls),
                  identified=sum("group" in r for r in recalls),
                  fully_recalled=sum(bool(r.get("fully_covered_by_prior_recall")) for r in recalls),
                  after_retire=sum(bool(r.get("retired_before")) for r in recalls),
                  retire_actions=len(events["retire_at"]),
                  maintenance=len(events["maintenance"]),
                  read_only=read_summary["counts"].get("only_read", 0),
                  reread=len(read_summary["all_seen"]), retired_only=len(read_summary["retired_only"]),
                  unknown_reads=len(read_summary.get("unknown_pages", [])),
                  commands=len(commands), unclassified=sum(c["group"] is None for c in commands),
                  repeats=sum(n - 1 for n in groups.values()), background=len(steps["jobs"]),
                  wait_refs=sum("wait_reference" in c["flags"] for c in commands),
                  unlinked=steps.get("unlinked"), unclosed=steps["pending"])
    if not task["usage"]["unknown"] and len(records) == steps["count"]:
        timeline = intervals(steps["jobs"], shapes, records)
        assert timeline["retained"] == task["native"]["retained"]
        result.update(adjacent=timeline["adjacent"], retained=timeline["retained"],
                      during=len(timeline["during"]), changed=len(timeline["during_changed"]),
                      plateau_requests=sum(x["count"] for x in timeline["plateaus"]))
    return result


def summarize(root, report):
    out, streams = {}, {}
    for key, row in report["tasks"].items():
        if row["stage"] != "continuation":
            continue
        n = int(key)
        p = root / {24: "mediafix", 38: "mediafix", 39: "warranty", 52: "wait470"}.get(n, "")
        t = row["morphz"]
        assert t["label"] == ("p1" if p == root else "fix1") + f"-{n}-morphz"
        if p not in streams:
            streams[p] = by_trial(p/"wire.jsonl"), by_trial(p/"messages.jsonl")
        wires, shapes = streams[p]
        rows = [x for x in wires[t["label"]] if not x.get("health_probe")]
        ends = {x["request"]: x for x in rows if x["phase"] == "end"}
        ordered = [ends[x["request"]] for x in rows if x["phase"] == "start"]
        path = p / f"steps-{n}.json"
        counts = activity(read(path), t, ordered, shapes[t["label"]])
        out[n] = dict(counts=counts, steps_sha256=fingerprint(path), trial_sha256=t["evidence_sha256"])
    assert len(out) == 27
    fields = set.union(*(set(x["counts"]) for x in out.values()))
    totals = {}
    for field in sorted(fields):
        numbers = [r["counts"].get(field) for r in out.values()]
        totals[field] = sum(numbers) if None not in numbers else None
    audit_path = root / "wait470/morphz-final.json"
    audit = read(audit_path)
    delivery = {}
    for n, row in report["tasks"].items():
        selected = [x for x in audit if x["tag"] == row["morphz"]["label"]]
        assert len(selected) == 1
        record = selected[0]
        assert record["verified"] and record["new"] == 0 and record["own_replies"] >= 1
        delivery[n] = {k: record[k] for k in ("state", "verified", "own_replies", "all_replies")}
    assert len(delivery) == 51
    return dict(tasks=out, totals=totals, primary_delivery=delivery, audit_sha256=fingerprint(audit_path))


def render(data):
    totals = data["totals"]
    def cell(row, a, b):
        x, y = row.get(a), row.get(b)
        return "未知" if x is None or y is None else f"{x}/{y}"
    lines = [
        "# ME-08 续跑的动作与用量排查", "",
        f"27 道题共 {totals['requests']} 笔 Morphz 任务请求。按最终归档的每题一次作答核对，"
        "不计探测、提前收卷、图片中断或诊断复测。原断点的 24 对另见[请求审计](request-audit.md)。", "",
        f"共调用 recall {totals['recalls']} 次，可定位事件的有 {totals['identified']} 次，"
        f"其中 {totals['fully_recalled']} 次返回的所有可核实片段已在此前 recall 中出现，"
        f"{totals['after_retire']} 次指向当时已退役的来源。"
        f"纯读请求中有 {totals['reread']} 次返回的所有可解析行都在此前请求中出现，"
        f"其中 {totals['retired_only']} 次所有行的先前来源均已退役。", "",
        f"这批没有观察到退役操作。另有 {totals['unknown_reads']} 个 read 回执无法按行解析，"
        "未计为完全重读。多线程任务按同题汇总，另一线程看过的行不一定对当前线程可见。"
        "这批证据不足以用退役后反复召回来解释两侧的成本差。", "",
        f"能匹配起止回执的后台命令区间共覆盖 {totals['during']} 次后续请求，"
        f"其中 {totals['changed']} 次没有完整保留上一笔输入。"
        "第 59 题第 15–20 和 27–31 笔命中量没有增长。后台回执分别在第 15、18 和 29 笔启动后返回，"
        "停滞同时覆盖等待和回执返回后的请求。另见[第 21、41 题独立验证](diagnostic-background.md)。", "",
        "全轮采用的 51 次 Morphz 正式作答均核对了首条输入对应的主会话回复。"
        "第 52 题最初只有子任务回复，已进入提前收卷账。主会话回复只证明已交付，正确性由评分器判定。", "",
        "| 题号 | 请求 | 完全重读/纯读 | 重复片段/召回 | 退役后召回 | 重复命令/执行 | 后台命令 | 后台期间前缀变化/请求 | 完整保留/相邻 |",
        "|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for n, v in [*((n, r["counts"]) for n, r in data["tasks"].items()), ("合计", totals)]:
        lines.append(f"| {n} | {v['requests']} | {cell(v,'reread','read_only')} | "
                     f"{cell(v,'fully_recalled','recalls')} | {v['after_retire']} | "
                     f"{cell(v,'repeats','commands')} | {v['background']} | "
                     f"{cell(v,'changed','during')} | {cell(v,'retained','adjacent')} |")
    lines += ["", "完全重读按只调用 read 的请求核对，比较文件、行号和行内容，"
              "同一次响应内的并行读取不互相计为已读。无法解析的页面不计为完全重读。"
              "召回按原始事件和实际返回的范围逐段核对。重复命令只表示同题内命令字符串完全相同。"
              "修改后复测、等待外部状态变化和重新确认结果都可能有必要，不能直接把这些次数当成可省请求。",
              "", "后台期间只统计能配对完成回执的区间，重叠区间内同一请求只计一次。"
              "前缀保留基于真实出站 input 的元素指纹，供应商是否命中另看用量回执。"
              "同一请求可能同时涉及多种动作，表中各列不能累加。", "",
              "[逐题计数](continuation-actions.json) · [正式成绩和成本](round2-me08.md)", ""]
    return "\n".join(lines)


if __name__ == "__main__":
    root, docs = map(Path, sys.argv[1:])
    report = read(docs/"round2-me08.json")
    assert report["complete"]
    result = summarize(root, report)
    save(docs/"continuation-actions.json", result)
    (docs/"continuation-actions.md").write_text(render(result))
