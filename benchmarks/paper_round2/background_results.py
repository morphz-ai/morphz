"""Compare two single-attempt diagnostic runs to the retained media-fix baselines."""
from pathlib import Path
import sys

from .formal_resume import analyze, by_trial, BACKGROUND, MEDIA, MEDIA_BINARY, NEW_WAIT, OLD_WAIT
from .reconcile_live import fingerprint, read, save
from .trace_costs import fixed_hits


def intervals(jobs, shapes, records):
    """A pending interval includes requests started after dispatch and before completion."""
    assert len(shapes) == len(records)
    assert all(w["digest"] == s["digest"] for w,s in zip(records, shapes))
    live = set()
    for job in jobs:
        if job["completion"] is not None:
            assert job["ordinal"] <= job["completion"] <= len(shapes)
            live.update(range(job["ordinal"] + 1, job["completion"] + 1))
    preserved = [s["full_previous"] for s in shapes[1:]]
    assert all(type(x) is bool for x in preserved)
    tails = [i for i,sh in enumerate(shapes,1) if i>1 and sh["retained"] == sh["previous_count"]-1]
    breaks = [i for i,v in enumerate(preserved,2) if not v]
    return dict(started=len(jobs), unknown=sum(x["completion"] is None for x in jobs),
                jobs=jobs, during=sorted(live), during_changed=sorted(live.intersection(breaks)),
                changes=breaks, retained=sum(preserved), adjacent=len(preserved), last_only=tails,
                plateaus=list(fixed_hits(records,3)))


def extract(p, key, t):
    rows = by_trial(p/"wire.jsonl")[t["label"]]
    starts = [r for r in rows if r["phase"]=="start" and not r.get("health_probe")]
    ends = {r["request"]:r for r in rows if r["phase"]=="end" and not r.get("health_probe")}
    records = [ends[r["request"]] for r in starts]
    shapes = by_trial(p/"messages.jsonl")[t["label"]]
    steps = read(p / f"steps-{key}.json")
    assert len(records) == steps["count"] == t["usage"]["requests"]
    assert t["binary_verified"] and not t["unmatched"] and not t["usage"]["unknown"]
    timeline = intervals(steps["jobs"],shapes,records)
    assert t["native"]["retained"] == timeline["retained"]
    return dict(timeline=timeline, steps_sha256=fingerprint(p/f"steps-{key}.json"),
                waiter_sha256=t["waiter_sha256"],
                **{k:t[k] for k in ("revision","binary_sha256","score","tests","error",
                    "agent_rc","valid","usage","ex_first","probes","events","native","evidence_sha256")})


def verify(root, n):
    diag = root / "bgdiag"
    lock = read(diag / "release.lock.json")
    plan = read(diag / "frozen.json")
    assert plan["commit"]==lock["commit"]==BACKGROUND and plan["version_parent"]==MEDIA
    assert lock["frozen"] == fingerprint(diag/"frozen.json")
    assert lock["watcher"] == NEW_WAIT and lock["binary"] != MEDIA_BINARY
    assert plan["previous_plan"]==fingerprint(root/"media-next/frozen.json")
    assert plan["ranks"] == [21,41] and n in plan["ranks"] and plan["live_arms"]==["morphz"]
    assert plan["transport"]=="unmodified" and not plan["prewarm"]
    original=read(root/"media-next/frozen.json")
    for k in ("paired_lock","model","window","effort","probe_fingerprint","historical_codex"):
        assert original[k]==plan[k]
    job=next(j for j in plan["jobs"] if j["rank"]==n)
    assert job in original["jobs"]
    baseline=read(root/"ledger.json")["tasks"][str(n)]
    for a in ("codex","morphz"):
        assert baseline[a]["evidence_sha256"]==plan["baseline"][str(n)][a]
    old=baseline["morphz"]
    assert old["revision"]==MEDIA and old["binary_sha256"]==MEDIA_BINARY
    cut = read(root/"wait470/cut.json")
    assert str(n) in cut["after" if n == 21 else "before"]
    old["waiter_sha256"] = NEW_WAIT if n == 21 else OLD_WAIT
    tag=f"fix1-{n}-morphz"
    path=diag/"evidence"/(tag+".json")
    candidate=analyze(read(path),by_trial(diag/"wire.jsonl")[tag],
                     by_trial(diag/"messages.jsonl")[tag],plan,job,"morphz",background_binary=lock["binary"])
    assert candidate["files"]["agent/instruction.md"]==old["files"]["agent/instruction.md"]
    candidate["evidence_sha256"]=fingerprint(path)
    candidate["waiter_sha256"]=lock["watcher"]
    control=baseline["codex"]
    return dict(rank=n, task=job["task"], control_reused=True,
                control={k:control[k] for k in ("score","tests","valid","error","usage","ex_first","evidence_sha256")},
                formal=extract(root,n,old),diagnostic=extract(diag,n,candidate))


def publish(root, docs):
    cases = [verify(root, n) for n in (21, 41)]
    costs = {k: sum(c[k]["usage"]["weighted"] for c in cases)
             for k in ("formal", "diagnostic", "control")}
    assert all(c[k]["score"] == 1 and c[k]["valid"] and not c[k]["error"]
               for c in cases for k in costs)
    def during(key):
        timelines = [case[key]["timeline"] for case in cases]
        n = sum(len(t["during"]) for t in timelines)
        changes = sum(len(t["during_changed"]) for t in timelines)
        return f"{n - changes}/{n}"
    out = [
        "# ME-08 后台命令与前缀保留",
        "",
        f"两题三组都通过。后台命令运行期间，完整保留前一笔输入的请求从 {during('formal')} "
        f"升至 {during('diagnostic')}。两题合计加权用量从 {costs['formal']:,.2f} "
        f"降至 {costs['diagnostic']:,.2f}，下降 {1-costs['diagnostic']/costs['formal']:.1%}，"
        f"比同题 Codex 的 {costs['control']:,.2f} 高 {costs['diagnostic']/costs['control']-1:.1%}。"
        "第 21 题请求数增加，总用量下降。第 41 题请求数和输出也同时下降，不能把全部降幅归因于前缀复用。",
        "",
        "选择正式批次中出现后台命令且用量偏高的两题。每题用 edce094f9 单独复测 Morphz 一次，"
        "沿用原 Codex 对照。正式成绩仍取 a2601b371。两次诊断均使用 4704817ef 等待器，"
        "第 21 题原作答也用该等待器，第 41 题原作答用旧等待器。",
        "",
        "| 题号 | 组别 | 得分 | 子项 | 请求 | 总输入 | 命中 | 未命中 | 输出 | 加权 | 去首笔 |",
        "|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for case in cases:
        for k, label in (("control", "Codex 原记录"), ("formal", "Morphz 正式"), ("diagnostic", "Morphz 诊断")):
            t = case[k]
            tests = t["tests"] or {}
            score = str(int(t["score"])) if t["valid"] and not t["error"] else "缺分"
            counts = f"{tests.get('passed')}/{tests.get('tests')}" if tests.get("tests") else "未知"
            a = t["usage"]
            assert a["unknown"] == 0
            u = a["known"]
            out.append(f"| {case['rank']} | {label} | {score} | {counts} | {a['requests']} | "
                       f"{u['input']:,} | {u['cached']:,} | {u['uncached']:,} | {u['output']:,} | "
                       f"{a['weighted']:,.2f} | {t['ex_first']['weighted']:,.2f} |")
    out += ["", "## 请求与后台命令的时间关系", "",
            "| 题号 | 组别 | 后台命令 | 缺完成时点 | 全程完整保留 | 命令执行中完整保留 | 仅末项变化 | 命中量不变的请求区间 |",
            "|---:|---|---:|---:|---:|---:|---:|---|"]
    for case in cases:
        for k, label in (("formal", "正式"), ("diagnostic", "诊断")):
            t = case[k]["timeline"]
            n = len(t["during"])
            live = f"{n-len(t['during_changed'])}/{n}" if n else "未观察到"
            runs = "、".join(f"{x['first']}–{x['last']}" for x in t["plateaus"]) or "无"
            out.append(f"| {case['rank']} | {label} | {t['started']} | {t['unknown']} | "
                       f"{t['retained']}/{t['adjacent']} | {live} | {len(t['last_only'])} | {runs} |")
    out += ["", "完整保留按上一笔出站 input 的所有元素逐项核对。仅末项变化指上一笔末项前的元素全部保留，"
            "不含完整保留。命令执行中按派发后至完成回执前已启动的请求计数，重叠区间去重。"
            "命中量不变指至少连续三次总输入递增且命中量为同一正数。", "",
            "加权单位为未命中输入加缓存输入的 0.05 倍，再加输出的 5 倍。每次作答分别去首笔。"
            "单题路径、工具选择、请求数和输出长度都可变化。未触发后台命令的作答无法验证该机制，"
            "两题不能估计全体任务的平均节省比例。", "",
            "[分组计量与时间区间](diagnostic-background.json) · [正式对照](round2-me08.md)", ""]
    save(docs/"diagnostic-background.json", cases)
    (docs/"diagnostic-background.md").write_text("\n".join(out))


if __name__ == "__main__" and sys.argv[2:3] == ["--publish"]:
    publish(Path(sys.argv[1]), Path(sys.argv[3]))
elif __name__ == "__main__":
    path, rank = Path(sys.argv[1]),int(sys.argv[2])
    result = verify(path,rank)
    save(path/f"bgdiag/checked-{rank}.json",result)
    for arm in ("formal","diagnostic"):
        t=result[arm]
        timeline=t["timeline"]
        print(arm,t["score"],t["tests"],t["usage"]["weighted"],t["ex_first"]["weighted"],
              timeline["jobs"],timeline["retained"],timeline["adjacent"],timeline["during_changed"])
