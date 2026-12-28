"""Rebuild the ME-08 round-two accounting offline, keeping the pause immutable."""
from collections import defaultdict
from pathlib import Path
import sys

from .formal_resume import ARMS, MEDIA, RELEASE, OLD_WAIT, account, media_recovery, summary, waiter_recovery
from .formal_resume import warranty_interruption, warranty_recovery
from .paired_statistics import compare, ledger_by_task, wire_signature
from .reconcile_live import fingerprint, read, save
from .trace_costs import usage


def historical(archive, docs):
    original = read(docs / "terminal-pause.json")
    wire = ledger_by_task(archive)
    trials = read(archive / "analysis/ecs.json")["trials"]
    result = {}
    for key, pair in original["tasks"].items():
        if pair["phase"] != "p1":
            continue
        row = dict(task=pair["task"], commit=pair["commit"], stage="previous")
        for arm in ARMS:
            data = pair[arm]
            label = data["label"]
            path = archive / "analysis/harbor-evidence/receipts" / (label + ".jsonl")
            assert fingerprint(path) == data["receipt_sha256"]
            records = sorted(wire[label], key=lambda r: (r["started"], r["ordinal"]))
            assert wire_signature(records) == trials[label]["wire_signature"]
            regular = account(records)
            assert not regular["unknown"] and regular["requests"] == data["usage"]["requests"]
            for k in ("input", "cached", "uncached", "output", "weighted"):
                assert regular["known"][k] == data["usage"][k]
            row[arm] = dict(label=label, valid=data["valid"], score=data["reward"],
                            tests=data["tests"], error=data["error"], agent_rc=data["agent_rc"],
                            binary_verified=True, binary_sha256=data["binary_sha256"],
                            usage=regular, ex_first=account(records[1:]), all_usage=regular,
                            probes=account([]), result_sha256=data["files"]["result.json"],
                            receipt_sha256=data["receipt_sha256"])
        result[int(key)] = row
    assert len(result) == 24
    return result


def observed(t):
    return t and t["valid"] and not t["error"] and t["score"] in (0, 1)


def merged(archive, root, docs):
    """Reuse each Codex control once. Keep partial attempts outside scored pairs."""
    rows = historical(archive, docs)
    base = summary(root, docs)
    retry = media_recovery(root)
    assert read(root / "ledger.json")["plan"] == base["plan"]
    waiter = waiter_recovery(root, base["tasks"])
    repaired = warranty_recovery(root, base["tasks"][39])
    if repaired:
        base["tasks"][39]["morphz"] = repaired
    original = base["tasks"][52].pop("morphz")
    assert original is waiter["previous"]
    if "morphz" in waiter:
        base["tasks"][52]["morphz"] = waiter["morphz"]
    for n, pair in base["tasks"].items():
        assert n not in rows
        if n in retry["tasks"]:
            replacement = retry["tasks"][n]
            assert "morphz" not in pair and replacement["codex"] == pair["codex"]
            assert replacement["control_reused"]
            if "morphz" in replacement:
                pair["morphz"] = replacement["morphz"]
                pair["morphz"]["waiter_sha256"] = OLD_WAIT
        row = dict(task=pair["task"], stage="continuation", order=pair["order"],
                   commit=pair.get("morphz", {}).get("revision"))
        for arm in ARMS:
            if arm not in pair:
                continue
            v = pair[arm]
            assert v["binary_verified"] and v["unmatched"] == 0
            row[arm] = {k: v[k] for k in (
                "label", "revision", "binary_sha256", "variant", "binary_verified",
                "score", "tests", "traces", "error", "valid", "agent_rc", "usage",
                "probes", "ex_first", "all_usage", "evidence_sha256", "noncompleted",
                "native", "events", "partial_events", "provider", "relay_only_statuses")}
            row[arm].update(result_sha256=v["files"]["result.json"],
                            receipt_sha256=v["files"]["receipts"])
            if arm == "morphz":
                row[arm]["waiter_sha256"] = v["waiter_sha256"]
        rows[n] = row
    assert len(rows) == 51
    labels = [p[a]["label"] for p in rows.values() for a in ARMS if a in p]
    assert len(labels) == len(set(labels))
    return dict(sorted(rows.items())), base["pre_agent"], waiter


def combine(accounts):
    known = usage([t["known"] for t in accounts])
    requests = sum(t["requests"] for t in accounts)
    unknown = sum(t["unknown"] for t in accounts)
    known["count"] = sum(t["known"]["count"] for t in accounts)
    assert known["count"] + unknown == requests
    return dict(requests=requests, unknown=unknown, known=known,
                weighted=None if unknown else known["weighted"],
                hit=None if unknown or not known["input"] else known["cached"] / known["input"])


def group(rows):
    matched = {n: p for n, p in rows.items() if all(a in p for a in ARMS)}
    scores = [{n: int(p[a]["score"]) for n, p in rows.items()
               if a in p and observed(p[a])} for a in ARMS]
    valid = {n: p for n, p in matched.items() if all(n in s for s in scores)}
    selected = [p for p in valid.values()
                if not any(p[a]["all_usage"]["unknown"] for a in ARMS)]
    def summed(items, field):
        return {a: combine([p[a][field] for p in items if a in p]) for a in ARMS}
    return dict(ranks=list(rows), ended=sum(a in p for p in rows.values() for a in ARMS),
                finished_pairs=len(matched), statistics=compare(*scores),
                complete_usage_pairs=len(selected), pair_cost=summed(selected, "usage"),
                ex_first=summed(selected, "ex_first"),
                both_pass=summed([p for p in selected if all(p[a]["score"] == 1 for a in ARMS)], "usage"),
                all_ended=summed(rows.values(), "all_usage"), probes=summed(rows.values(), "probes"))


def summarize(archive, root, docs):
    rows, failures, waiter = merged(archive, root, docs)
    after = {n: p for n, p in rows.items() if p["stage"] == "continuation"}
    versions = defaultdict(dict)
    for n, p in rows.items():
        if p["commit"]:
            versions[p["commit"]][n] = p
    partial = read(root / "interrupted-images.json")
    assert set(partial) == {"24", "38"}
    partial["39"] = warranty_interruption(root)
    early = waiter["previous"]
    assert early["usage"]["unknown"] == 0
    partial["52"] = dict(usage=early["usage"]["known"], ex_first=early["ex_first"]["known"],
                         score=early["score"], tests=early["tests"], result_sha256=early["files"]["result.json"],
                         scored=True, reason="collected_before_primary_delivery")
    separate = usage([v["usage"] for v in partial.values()])
    separate["count"] = sum(v["usage"]["count"] for v in partial.values())
    cohort = group(rows)
    post = group(after)
    done = post["ended"] == 54
    outstanding = {n: [a for a in ARMS if a not in p] for n, p in after.items() if not all(a in p for a in ARMS)}
    assert sum(map(len, outstanding.values())) == 54 - post["ended"]
    cut = read(root / "wait470/cut.json")
    for field in ("before", "after"):
        cut[field] = sorted(map(int, cut[field]))
    setup = root / "media-next/check47"
    dock = read(setup / "check47f/lock.json")
    for arm in ARMS:
        assert dock[f"p1-47-{arm}"]["nofile47.yaml"] == fingerprint(setup / "nofile47.yaml")
        proof = setup / f"verified-{arm}.json"
        if proof.is_file():
            observed_config = read(proof)
            assert observed_config["arm"] == arm
            assert observed_config["legacy-workstation"] == observed_config["legacy-app"] == "healthy"
            assert {"Name": "nofile", "Soft": 65536, "Hard": 65536} in observed_config["limits"]
            dock[f"p1-47-{arm}"]["live_verification"] = fingerprint(proof)
        else:
            assert arm not in rows[47]
    mcp = {}
    for arm in ARMS:
        folder = root / "mcp" / arm
        hashes = {name: digest for digest, name in
                  (line.split() for line in (folder / "trial51.sha256").read_text().splitlines())}
        for name in ("formal_agent51.py", "trial51.sh", "task_mcp.py"):
            assert hashes[name] == fingerprint(folder / name)
        if (folder / "mcp-check.json").is_file():
            proof = read(folder / "mcp-check.json")
            assert proof["transport"] == "sse" and proof["mode"] == "exec"
            assert proof["tools"] > 0 and proof["client"] == hashes["task_mcp.py"]
            hashes["discovered"] = proof["tools"]
        elif done:
            raise ValueError("Missing MCP discovery receipt")
        if (folder / "commands.json").is_file():
            commands = read(folder / "commands.json")
            assert set(commands) == {"commands", "mcp_reference", "unresolved"}
            assert all(type(n) is int and n >= 0 for n in commands.values())
            hashes["command_counts"] = commands
        mcp[arm] = hashes
    assert mcp["morphz"]["task_mcp.py"] == mcp["codex"]["task_mcp.py"]
    sensitivity = group({n: row for n, row in rows.items() if n not in (24, 38, 39, 47, 51, 52, 61)})
    output = dict(round=2, previous_sha256=fingerprint(docs / "terminal-pause.json"),
                  model="gpt-6.3-astra", effort="high", window=262144, codex="0.180.0",
                  tasks=rows, continuation=post, formal=cohort,
                  by_commit={rev: group(block) for rev, block in versions.items()},
                  pending=outstanding, pre_agent_continuation=failures, complete=done,
                  waiter_cut=cut, workstation=dock, task_mcp=mcp, sensitivity=sensitivity,
                  waiter_commit=waiter["waiter"], waiter_build=fingerprint(root / "wait470/watcher.sha256"),
                  interrupted=partial, interruptions_known=separate)
    if done:
        assert cohort["ended"] == 102 and len(versions[MEDIA]) == 10 and len(versions[RELEASE]) == 17
    return output



def amount(n):
    return "未知" if n is None else f"{n:,.2f}"


def share(n):
    return "未知" if n is None else f"{n:.2%}"


def ratio(a, b):
    return "未知" if a is None or not b else f"{a / b:.3f}"


def per_score(x):
    if not x:
        return "待归档"
    score = str(int(x["score"])) if observed(x) else "缺分"
    tests = x.get("tests") or {}
    if x.get("traces"):
        r = x["traces"]
        return f"{score}（轨迹 {r['passed_traces']}/{r['total_traces']}）"
    if tests.get("tests"):
        return f"{score}（{tests['passed']}/{tests['tests']}）"
    return score


def render(report):
    f, post = report["formal"], report["continuation"]
    stats = f["statistics"]
    pending = list(report["pending"])
    state = "已结束" if report["complete"] else "仍在执行"
    out = [
        "# ME-08 第二轮正式对照",
        "",
        f"**{state}。** 共 51 对，已归档 {f['ended']}/102 次作答。"
        f"其中 {stats['pairs']} 对有双侧有效分，Morphz 通过 {stats['passed'][0]} 题，"
        f"Codex 通过 {stats['passed'][1]} 题。"
        f"两边都通过 {stats['both_pass']} 题，只有 Morphz 通过 {stats['only'][0]} 题，"
        f"只有 Codex 通过 {stats['only'][1]} 题。",
        "",
        f"[原断点](terminal-pause.json)之后已归档 {post['ended']}/54 次作答。"
        + ("尚未归档的题号为 " + "、".join(map(str, pending)) + "。" if pending else "27 对均已结束。"),
        "",
        "## 按实际版本核算",
        "",
        "同题比较使用相同题包、验收器和档位。固定模型 gpt-6.3-astra，推理深度 high，"
        "窗口 262,144，Codex CLI 0.180.0。下表版本为同题 Morphz 的实际提交。"
        "各组题目不同，跨组差异不能解释为版本的因果效果。",
        "",
        "| 版本或范围 | 有效配对 | Morphz 通过 | Codex 通过 | 计量完整对 | Morphz 请求 | Codex 请求 | Morphz 加权 | Codex 加权 | 比值 | 去首笔比值 |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    groups = [(k[:9], group) for k, group in report["by_commit"].items()]
    for name, g in [*groups, ("断点之后", post), ("全部正式", f), ("敏感性分析", report["sensitivity"])]:
        s = g["statistics"]
        x, y = (g["pair_cost"][a] for a in ARMS)
        c, d = (g["ex_first"][a]["weighted"] for a in ARMS)
        p, q = s.get("passed", ["—", "—"])
        out.append(f"| {name} | {s['pairs']} | {p} | {q} | {g['complete_usage_pairs']} | "
                   f"{x['requests']} | {y['requests']} | {amount(x['weighted'])} | {amount(y['weighted'])} | "
                   f"{ratio(x['weighted'], y['weighted'])} | {ratio(c,d)} |")
    out += ["", "表中的成本只含双侧有效且用量完整的同题作答。未命中输入、缓存输入、输出的权重依次为 1、0.05、5。"
            "这些是加权 token 单位，无法直接换算为账单金额。去首笔按每个系统每题分别去除第一笔任务请求。"
            "恢复探测和中断另列。各汇总行有重叠，不能相加。"
            "敏感性分析同时排除图片中断后恢复的第 24、38、39 题、工作站配置调整的第 47 题、"
            "通过命令行接入 MCP 的第 51 题、提前收卷后恢复的第 52 题和有目录权限问题的第 61 题。", ""]
    if report["complete"]:
        lo, hi = stats["paired_bootstrap_95"]
        out += [f"双侧有效题的通过率差为 {stats['rate_difference']*100:.2f} 个百分点，"
                f"按题配对自助法 95% 区间为 [{lo*100:.2f}, {hi*100:.2f}] 个百分点，"
                f"精确双侧 McNemar 检验 p = {stats['mcnemar_exact_two_sided']:.4f}。"
                "抽样单位是题，版本分层及成本驱动的暂停恢复限制了外推范围。", ""]
    out += ["## 用量总账", "",
            "| 范围 | 系统 | 请求 | 总输入 | 命中 | 未命中 | 输出 | 命中率 | 已知加权 | 未知笔数 |",
            "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for name, g in [("正式归档含缺分与探测", f["all_ended"]), ("断点之后归档含探测", post["all_ended"]),
                    ("其中恢复探测", post["probes"]), ("双侧有效同题", f["pair_cost"]),
                    ("断点之后双侧有效同题", post["pair_cost"]), ("断点之后均通过", post["both_pass"])]:
        for a, who in zip(ARMS, ("Morphz", "Codex")):
            x = g[a]
            v = x["known"]
            out.append(f"| {name} | {who} | {x['requests']} | {v['input']:,} | {v['cached']:,} | "
                       f"{v['uncached']:,} | {v['output']:,} | {share(x['hit'])} | {amount(v['weighted'])} | {x['unknown']} |")
    cuts = report["interruptions_known"]
    out += ["",
            f"另有三次图片题中断和第 52 题提前收卷，共 {cuts['count']} 笔，已知加权用量 {amount(cuts['weighted'])}。"
            "原始记录进入中断账。用量表只对已知回执求和，有缺失的总额为未知。"
            "预试、定向诊断和其他实验均单列。", "",
            "## 逐题官方分数与用量", "",
            "括号内为通过的子项数。第 24 题按 reward.json 计分，另列通过轨迹。"
            "任务正式分、评分脚本是否运行完毕、子项通过率分别核实。", "",
            "| 题号 | 任务 | 版本 | Morphz | Codex | 请求 M/C | 加权 M/C | 去首 M/C |",
            "|---:|---|---|---:|---:|---:|---:|---:|"]
    for n, p in report["tasks"].items():
        x, y = (p.get(a) for a in ARMS)
        def cell(t, field, key):
            if t is None:
                return "—"
            return amount(t[field][key]) if key == "weighted" else str(t[field][key])
        def duo(field, key):
            return " / ".join(cell(t, field, key) for t in (x, y))
        out.append(f"| {n} | {p['task']} | {(p['commit'] or '待归档')[:9]} | {per_score(x)} | {per_score(y)} | "
                   f"{duo('usage','requests')} | {duo('usage','weighted')} | {duo('ex_first','weighted')} |")
    out += ["", "## 缺项与恢复", "",
            "- 第 15 题首次启动失败后，两侧均完成作答，评分器超时。两边都缺分。第 61 题保留原始目录权限异常和实际分数。",
            "- 第 24、38 题首次遇到图片估算问题，保留中断轨迹。独立使用 a2601b371 恢复，Codex 各只计一次。"
            "第 24 题在第 4、5、28 笔和第 38 题在第 11 笔出现多图乱序，恢复后两题均无连续重建。"
            "第 24 题第 45 笔发生一次原生接续回退，下一笔命中恢复。",
            "- 后续图片、文档或图形界面风险组为第 21、41、46、47、49、51、54 题。"
            "这些题首次 Morphz 作答冻结为 a2601b371。两组均为 11 个工具。",
            "- 第 39 题原版 b293de217 在第 7、8、9 笔收到乱序图片，第 11 至 15 笔连续出现 incomparable。"
            "第 15 笔在暂停前发出，云端转发器冻结时有 14 笔回执，上游完成 15 笔。"
            "原尝试已知加权用量 693,430.60，计入中断账。独立恢复使用 a2601b371 和 4704817ef 等待器。",
            "- 第 47 题首次环境启动失败，未启动 Agent，未转发模型请求。独立检查中仅将工作站容器的"
            "文件描述符上限设为 65,536，原健康检查通过。两侧使用相同 Compose 配置，原题包和评分器不变。",
            "- 第 51 题首次在 Harbor 的 MCP 能力检查时被拒绝，未转发模型请求。两侧驱动通过相同的"
            "命令行客户端和环境变量接入题包的 Playwright SSE 服务，保留原始提示和工具表。"
            "两侧安装时都发现 22 个工具，这些工具可通过 shell 调用，未加入模型原生工具表。"
            "在 Morphz 的 22 条和 Codex 的 35 条命令文本中都未找到独立的 MCP 关键词。"
            "工具发现成功不能证明运行中实际使用过该服务。",
            "- 第 52 题 Codex 首次在准备可执行文件时失败，未转发请求。第 45、52 题改为上传前设置权限，"
            "保留原题的普通用户、原始二进制及哈希检查。",
            "- 第 52 题 Morphz 首次得到 0 分（1/5），但原始输入所在的主线程仍然开放，"
            "两条回复均来自子会话。23 笔用量 215,931.00 单列。新等待器 4704817ef 核对首条输入和主会话交付，"
            "用于这题独立补测和另 14 道尚未启动的 Morphz 作答。Codex 只计原有效作答。"
            "第 52 题原分不进入修订后配对统计。",
            "- 版本构建与第 17 题诊断及部分正式作答重叠。编译容器的 CPU 限额在启动约 4 分半后才生效。"
            "并行环境下的墙钟耗时只用于记录运行过程。"]
    for n, p in report["tasks"].items():
        for a in ARMS:
            if a in p and p["stage"] == "continuation":
                t = p[a]
                if (not observed(t) or t["agent_rc"] != 0 or t["all_usage"]["unknown"]
                        or t["relay_only_statuses"] or t["noncompleted"]):
                    out.append(f"- 第 {n} 题 {a} 的异常为 {t['error'] or '未标明'}，"
                               f"Agent 返回码 {t['agent_rc']}，用量未知 {t['all_usage']['unknown']} 笔，"
                               f"转发未正常结束 {t['noncompleted']} 笔，本地拒绝 {len(t['relay_only_statuses'])} 笔。")
    out += ["", "[逐题复核数据与版本指纹](round2-me08.json)保留分组、未命中量、工具和维护计数。"
            "对历史样本只列已有证据。原题、私有请求、输出内容和鉴权信息不随报告导出。", ""]
    return "\n".join(out)


if __name__ == "__main__":
    archive, root, docs = map(Path, sys.argv[1:])
    report = summarize(archive, root, docs)
    save(docs / "round2-me08.json", report)
    (docs / "round2-me08.md").write_text(render(report))
    print(report["continuation"]["ended"], report["formal"]["statistics"]["pairs"])
