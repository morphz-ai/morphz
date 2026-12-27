"""Join manually reviewed action ordinals to the frozen ME-08 receipts. No network."""
from itertools import groupby
from pathlib import Path
import sys

from .reconcile_live import fingerprint, lines, read, save
from .terminal_results import ARMS, label
from .usage_events import signature

# One-based within a trial, by receipt start time. These are annotations from the
# stopped node, not predictions from token usage. Some groups intentionally overlap.
REVIEW = {
    13: {
        "retire": [59, 118],
        "retired_output_half_or_more": [
            60, 61, 63, 64, 67, 69, 71, 74, 75, 82, 86, 93, 100, 119, 120, 121,
            123, 124, 125, 126, 129, 130, 137, 144],
        "retired_output_80pct_inspection_only": [67, 120, 121, 123, 124, 137],
        "retired_output_80pct_with_test": [119],
    },
    17: {
        "config_only": [
            69, 72, 83, 84, 85, 94, 96, 105, 106, 108, 111, 114, 116, 117, 123,
            125, 128, 129, 130, 131, 134, 135, 138, 143, 145, 151, 154],
        "config_and_latest": [87, 90, 112, 120, 126, 133, 136, 139, 140, 141, 147, 149, 153],
        "config_and_other_work": [
            68, 70, 71, 75, 76, 77, 81, 86, 88, 89, 91, 92, 93, 95, 97, 99, 102, 103,
            107, 109, 110, 113, 115, 119, 121, 122, 124, 132, 137, 142, 146, 150, 152, 155],
        "change_config": [64, 82, 156],
        "background": [98, 157, 160],
        "other_work": [65, 66, 67, 73, 74, 78, 79, 80, 100, 104, 118, 127, 144, 148, 158, 159],
        "no_tool": [101, 161],
    },
    18: {
        "retire": [94, 141],
        "read_only_all_lines_seen": [
            21, 24, 29, 36, 58, 60, 61, 80, 81, 89, 92, 104, 109, 118, 133, 151, 159, 162],
        "read_only_all_lines_previously_retired": [104, 118, 151],
        "qwen3_same_revision": [10, 103, 151],
        "late_stream_probes": [144, 147, 149, 153, 155, 157, 161, 163, 166, 167, 170, 172],
    },
}
RECALL = {8: [9], 25: [14], 26: [16], 28: [3, 7, 17], 31: [3, 5, 9, 12], 61: [18]}


def usage(rows):
    inp, cached, out = (sum(row[k] for row in rows) for k in ("input", "cached", "output"))
    return dict(count=len(rows), input=inp, cached=cached, uncached=inp-cached, output=out,
                weighted=(20*(inp-cached) + cached + 100*out)/20)


def fixed_hits(rows, minimum):
    """Maximal runs within one trial. Count only positive, constant hits and growing input."""
    for hits, group in groupby(enumerate(rows, 1), key=lambda p: p[1]["cached"]):
        part = list(group)
        if hits <= 0 or len(part) < minimum:
            continue
        block = [row for _, row in part]
        if not all(a["input"] < b["input"] for a, b in zip(block, block[1:])):
            continue
        start, end = part[0][0], part[-1][0]
        yield dict(first=start, last=end, hits_per_request=hits,
                   input_range=[block[0]["input"], block[-1]["input"]],
                   previous_input=rows[start-2]["input"] if start > 1 else None,
                   **usage(block))


def load_rows(m, checkpoint, n, arm):
    tag = label(n, arm)
    path = m / "analysis" / "harbor-evidence" / "receipts" / (tag+".jsonl")
    frozen = checkpoint[str(n)]
    if not frozen["commit"].startswith("35985f3ae") or not frozen[arm]["valid"] or (
            fingerprint(path) != frozen[arm]["receipt_sha256"]):
        raise ValueError(f"wrong snapshot for {tag}")
    raw = sorted(lines(path), key=lambda r: r["t"])
    if len({r["t"] for r in raw}) != len(raw):
        raise ValueError("ambiguous start times")
    return [dict(input=r["usage"]["input_tokens"],
                 cached=r["usage"]["input_tokens_details"]["cached_tokens"],
                 output=r["usage"]["output_tokens"], key=signature({"digest": r["sha"]}))
            for r in raw]


def pick(rows, ids):
    if len(set(ids)) != len(ids) or not all(1 <= i <= len(rows) for i in ids):
        raise ValueError("duplicate or invalid request ordinal")
    return dict(ordinals=ids, **usage([rows[i-1] for i in ids]))


def plot(rows, changes):
    """Both series refer to the same request. The gap is the uncached input."""
    svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="960" height="430" viewBox="0 0 960 430" role="img" aria-labelledby="title desc">',
           '<title id="title">第 13 题 Morphz 每笔输入和缓存命中</title>',
           '<desc id="desc">两次退役重建后命中分别连续 19 笔不变。橙色部分为未命中输入。</desc>',
           '<rect width="960" height="430" fill="#fbfaf6" rx="12"/>',
           '<g font-family="system-ui,sans-serif" fill="#183744" font-size="14">',
           '<text x="24" y="36" font-size="21" font-weight="600">第 13 题 · Morphz 每笔输入</text>',
           '<text x="24" y="65">堆叠总高度为该笔输入，单位为千 tokens</text>']
    colors = ("#22796f", "#e8954b")
    for x, color, name in zip((676, 808), colors, ("命中输入", "未命中输入")):
        svg.append(f'<rect x="{x}" y="25" width="16" height="12" fill="{color}"/>')
        svg.append(f'<text x="{x+23}" y="37">{name}</text>')
    assert len(rows) == 150
    for y in range(0, 201, 50):
        svg.append(f'<path d="M65 {353-y}h855" stroke="#ced7d5"/>')
        svg.append(f'<text x="55" y="{358-y}" text-anchor="end">{y}</text>')
    for i, row in enumerate(rows, 1):
        x = 65 + 5.7*(i-1)
        bottom = 353
        for value, color in zip((row["cached"], row["input"]-row["cached"]), colors):
            bottom -= value/1000
            svg.append(f'<rect x="{x:.1f}" y="{bottom:.3f}" width="5.3" height="{value/1000:.3f}" fill="{color}"/>')
        if i == 1 or i % 15 == 0:
            svg.append(f'<text x="{x+2.7:.1f}" y="376" text-anchor="middle">{i}</text>')
    for change in changes:
        if change["rank"] == 13:
            i = change["ordinal"]
            x = 65 + 5.7*(i-.5)
            name = "退役后重建" if change["reason"] == "retired" else "契约变化"
            svg.append(f'<path d="M{x:.1f} 115V353" stroke="#53374b" stroke-dasharray="4 3"/>')
            svg.append(f'<text x="{x:.1f}" y="106" text-anchor="middle" font-weight="600">{i} · {name}</text>')
    svg.append('<text x="490" y="409" text-anchor="middle">模型请求序号</text></g></svg>')
    return "\n".join(svg)+"\n"


def calculate(m, d):
    snap = read(d/"cost-22.json")
    checkpoint = read(d/"terminal-pause.json")["tasks"]
    tasks = {t["rank"]: t for t in snap["tasks"]}
    assert len(tasks) == 22 and not {15, 53}.intersection(tasks)
    reasons = {(tag, key): reason for tag, key, reason, *_ in lines(m/"analysis"/"ecs.usage.jsonl")}
    ledger, reviewed, changes = {}, {}, []
    for n, task in tasks.items():
        for arm in ARMS:
            rows = load_rows(m, checkpoint, n, arm)
            ledger[n, arm] = rows
            totals = usage(rows)
            assert totals.pop("count") == task[arm]["requests"]
            assert all(task[arm][k] == v for k, v in totals.items())
        rows = ledger[n, "morphz"]
        groups = dict(REVIEW.get(n, {}))
        if n in RECALL:
            groups["recall"] = RECALL[n]
        if n == 17:
            assert sorted(i for ids in groups.values() for i in ids) == list(range(64, 162))
            checks = sorted(groups["config_only"] + groups["config_and_latest"])
            groups["status_only"] = checks
            groups["status_only_94_155"] = [i for i in checks if 94 <= i <= 155]
        if groups:
            reviewed[n] = {k: pick(rows, ids) for k, ids in groups.items()}
        for i, row in enumerate(rows, 1):
            reason = reasons[label(n, "morphz"), row["key"]]
            if reason in ("retired", "contract_changed"):
                changes.append(dict(rank=n, ordinal=i, reason=reason, **usage([row])))
    runs = {arm: [dict(rank=n, **r) for n in tasks for r in fixed_hits(ledger[n, arm], 3)]
            for arm in ARMS}
    sensitivity = {}
    for length in (3, 5, 10):
        sensitivity[length] = {}
        for arm in ARMS:
            blocks = [r for r in runs[arm] if r["count"] >= length]
            sensitivity[length][arm] = dict(tasks=len({r["rank"] for r in blocks}),
                runs=len(blocks), requests=sum(r["count"] for r in blocks),
                uncached=sum(r["uncached"] for r in blocks))
    return dict(reviewed=reviewed, rebuilds=changes, growing_input_fixed_hits=sensitivity,
                runs_at_least_five={k: [r for r in v if r["count"] >= 5] for k, v in runs.items()})


if __name__ == "__main__":
    root, docs = map(Path, sys.argv[1:])
    data = calculate(root, docs)
    save(docs/"trace-costs.json", data)
    frozen = read(docs/"terminal-pause.json")["tasks"]
    (docs/"trace-13.svg").write_text(plot(load_rows(root, frozen, 13, "morphz"), data["rebuilds"]))
