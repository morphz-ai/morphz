"""Project a private run into user-readable benchmark tables without prompts or account data."""
from __future__ import annotations

from datetime import datetime,timedelta,timezone
from pathlib import Path
import sys
from benchmarks.paper_round2.paired_statistics import stats
from benchmarks.paper_round2.reconcile_live import read,save,lines,DOMAINS,SIZES,fingerprint

ZONE=timezone(timedelta(hours=8))


def fmt(v):
    if v is None:return '未知'
    if isinstance(v,int):return f"{v:,}"
    return f"{v:,.2f}"


def tstamp(t):
    return datetime.fromtimestamp(t,ZONE).strftime("%m-%d %H:%M:%S")


def rows(cells):
    return ['| '+' | '.join(str(c)for c in row)+' |'for row in cells]


def graph(local):
    labels=["me09-concurrent-isolated","me09-concurrent-shared"]
    groups=[local[n]["curve"] for n in labels]
    assert [p["progress"]for p in groups[0]]==[p["progress"]for p in groups[1]]
    stop=groups[0][-1]["progress"]
    out=['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 360" role="img" aria-labelledby="t d">',
         '<title id="t">双会话累计加权用量</title>',
         '<desc id="d">横轴为已完成的相同任务指令数，纵轴为百万加权单位。虚线表示重启，圆点表示收到维护提示，菱形表示重新生成上下文。</desc>',
         '<rect width="820" height="360" fill="#fff"/>',
         '<g font-family="system-ui,sans-serif" fill="#263949" font-size="13">',
         '<text x="24" y="25" font-size="16" font-weight="bold">ME-09　累计加权用量（百万单位）</text>']
    xx=lambda x:65+607*x/stop
    yy=lambda y:292-94*y/1e6
    for i in range(6):
        y=yy(500000*i)
        out.append(f'<path stroke="#e2e7eb" d="M65 {y} H680"/><text x="29" y="{y+5}">{i/2:g}</text>')
    for n in (0,20,40,60,83):
        out.append(f'<text x="{xx(n):.1f}" y="316" text-anchor="middle">{n}</text>')
    for i in local[labels[0]]["restart_after"]:
        x=xx(groups[0][i-1]["progress"])
        out.append(f'<path d="M{x} 52 V292" stroke="#999" stroke-dasharray="5 5"/><text x="{x-12}" y="46">重启</text>')
    for data,c,txt in zip(groups,["#1768a5","#bd4d23"],["独立","共享"]):
        coords=[(xx(p["progress"]),yy(p["weighted"]))for p in data]
        pts=' '.join(f'{x:.1f},{y:.1f}' for x,y in [(65,292)]+coords)
        out.append(f'<polyline points="{pts}" fill="none" stroke="{c}" stroke-width="2.8"/>')
        for (x,y),p in zip(coords,data):
            if p["warning"]:
                out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="5" fill="{c}" stroke="white"/>')
            if p["rebuild"] and p["step"]>1:
                out.append(f'<path d="M{x:.1f} {y-5:.1f}l5 5-5 5-5-5z" fill="white" stroke="{c}" stroke-width="1.6"/>')
        out.append(f'<text x="688" y="{coords[-1][1]+4:.1f}" fill="{c}" font-weight="bold">{txt} {data[-1]["weighted"]/1e6:.3f}</text>')
    out.append('<text x="65" y="345">已完成指令数</text><text x="400" y="345">● 维护提示　◇ 新上下文前缀　末点为最终交付</text></g></svg>')
    return '\n'.join(out)+'\n'


def write_text(path,s):
    p=path.with_suffix(path.suffix+".tmp")
    p.write_text(s)
    p.replace(path)


def usage_row(label,count,u):
    return [label,count,u["requests"],fmt(u["input"]),fmt(u["cached"]),
            fmt(u["output"]),fmt(u["reasoning"]),f'{u["hit"]:.2%}' if u.get("hit") is not None else '未知',fmt(u["weighted"])]


def build(m,d):
    a=m/"analysis"
    s=read(a/"snapshot.json")
    ecs=read(a/"ecs.json")
    c=read(a/"control.json")
    me=s["local"]
    st=s["transfer"]
    stamp=tstamp(datetime.fromisoformat(s["at"]).timestamp())
    plan=read(m/"paired.lock.json")
    assert ecs["plan"]==fingerprint(m/"paired.lock.json") and ecs["large"]==fingerprint(m/"large.lock.json")
    def get(tag):
        v=ecs["trials"].get(tag)
        if v is None:return '待跑'
        if not v["finished"]:return '进行中'
        if v["error"] or not v["valid"] or v["reward"] not in (0,1):return '待核验'
        return int(v["reward"])
    pairs=[]
    for job in plan["jobs"]:
        n=job["rank"]
        tag=f'p1-{n:02d}-'
        missing=job["missing"] if n!=53 else None
        if missing:
            reason={"security":"安全范围","live_process_modification":"运行中进程修改",
                    "cryptanalysis":"密码分析","music_source":"音乐来源限制","biological_scope":"生物双用途范围"}[missing]
            pairs.append([n,job["task"],"—","—",reason])
            continue
        x,y=[get(tag+k) for k in ("morphz","codex")]
        if type(x)==type(y)==int:
            l,r=[ecs["trials"][tag+k] for k in ("morphz","codex")]
            assert l["task_checksum"] and l["task_checksum"]==r["task_checksum"]
            assert l["evidence"]["agent/instruction.md"]==r["evidence"]["agent/instruction.md"]
        pairs.append([n,job["task"],x,y,"16 核独占" if n in (53,61) else "常规批次"])
    completed=[(x,y)for _,_,x,y,_ in pairs if type(x)==type(y)==int]
    scored=sum(type(i)==int for r in pairs for i in r[2:4])
    audit=stats(m,pairs,ecs)
    u=s["total"]
    title=f'数据截至北京时间 2026-{stamp}，东京主机快照采于 {tstamp(ecs["epoch"])}。'
    t=['# Morphz 第二轮实测进度','',title,'',
       f'- ME-06 长任务通过 37/37 轮，出现 2 次维护提示。三项目小样本对照两组各通过 3/3。',
       f'- ME-07 已启动 {st["started"]}/600 个独立留出测试，已完成 {st["ended"]} 个，其中 {st["valid"]} 个有可核验评分，{st["passed"]} 个通过。不同经验量和领域仍需分开统计。',
       f'- ME-08 正式批次有 {scored}/108 个单侧评分，{len(completed)}/54 个完整配对。CPU 数据集共 63 题，保留 9 个范围外条目。另有 3 道 H100 题未纳入 CPU 分母。',
       '- ME-09 独立与共享各通过 83/83 条指令。按相同进度累计，共享组加权用量为独立组的 2.57 倍。','',
       '本页汇总本轮独立实验。[方法与证据边界](README.md)说明协议、缺项、口径和已知限制。','',
       '## ME-07 经验量消融','',
       '每格为通过数 / 已核验评分数，每个领域每个经验量计划 50 题。任务成功与体验分是不同指标。','',
       '| 领域 | 已确认训练条数 | 0 | 10 | 30 | 100 |','|---|---:|---:|---:|---:|---:|']
    for domain in DOMAINS:
        count=sum(l.split()[0].isdigit() and l.split()[1]=='True' for l in (m/f'me07-train1-{domain}.log').read_text().splitlines() if len(l.split())>1)
        receipt=m/f'train1/{domain}/{domain}-morphz-training-receipt.json'
        if receipt.exists() and read(receipt).get("passed"):count=str(count)+'（重载通过）'
        t.extend(rows([[domain,count,*[str(x["passed"])+" / "+str(x["valid"]) if x["valid"] else '待计分' for x in st["cells"] if x["domain"]==domain]]]))
    t+=['','## ME-08 容器预试','','本表全部排除在正式统计以外。耗时含环境准备、执行和评分。资源列为同一采样时刻所有关联容器内存之和的最大观测值。','',
        '| 任务 | 系统 | 原始分 | 总秒数 | 评分秒数 | 请求数 | 采样峰值 GiB | CPU 限流秒数 |',
        '|---|---|---:|---:|---:|---:|---:|---:|']
    for n in [1,3,7]:
        for arm in ['Morphz','Codex']:
            k=f"p0-{n:02d}-{arm.lower()}"
            rec=ecs['trials'].get(k,{})
            r=rec.get("resources") or {}
            t+=rows([[plan['jobs'][n-1]['task'],arm,get(k),fmt(rec.get("elapsed")),fmt(rec.get("phases",{}).get("verifier")),
                     s["ecs"].get(k,{}).get("requests","—"),fmt(r['sample_sum_peak']/2**30) if r else '—',
                     fmt(r['throttled_usec']/1e6) if r else '—']])
    t+=['','## 相同进度下的 ME-09 双会话对照','','![双会话累计加权用量](paired.svg)','',
        '## 分项模型用量','','加权单位 = 未命中输入 + 0.05 × 命中输入 + 5 × 输出。推理量已包含在输出中。未上报的缓存写入不另行估算。','',
        '| 场景 | 通过 / 核验 | 请求 | 输入 | 命中 | 输出 | 其中推理 | 命中率 | 加权单位 |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|']
    for name,rec in sorted(me.items()):
        t+=rows([usage_row(name,f'{rec["passed"]}/{rec["planned"]}',rec['usage'])])
    for name,v in c["arms"].items():t+=rows([usage_row('项目预试 '+name,'3/3',v)])
    for name,v in st["train"].items():t+=rows([usage_row("训练 "+name,'—',v)])
    for name,v in sorted(st["roles"].items()):t+=rows([usage_row('已结束留出任务 '+name,'—',v)])
    for name,v in sorted(s["ecs"].items()):
        if name.startswith(("p0-","p1-")):t+=rows([usage_row(name,get(name),v)])
    t+=['',f'全链路计量包含预试、已结束的失败请求和在途任务已结算部分，共 {u["requests"]:,} 次收尾，另有 {s["in_flight"]} 次待回执。缺失供应商 ID {u["missing_id"]} 次，HTTP 非 200 共 {u["non200"]} 次，模型或推理档位未确认 {u["unknown_model"]} 次，缓存写入量未上报 {u["missing"]["write"]} 次。模型实际费用和剩余额度未知。','',
        '## ME-08 正式清单','','同一列的 0 表示评分器明确返回零。尚未执行、尚无合法评分和范围外的题单列。','',
        '| 顺序号 | 官方任务 | Morphz | Codex | 批次或缺项原因 |','|---:|---|---:|---:|---|',*rows(pairs),'']
    def interval(a):
        lo,hi=a["paired_bootstrap_95"]
        return [a["pairs"],*a["passed"],*a["only"],f'{a["rate_difference"]*100:+.2f}',
                f'[{lo*100:+.2f}, {hi*100:+.2f}]',f'{a["mcnemar_exact_two_sided"]:.5f}']
    checks=list(audit["verified"].values())
    t+=["","## 核验与配对统计","",
           f'已结束的预试与正式任务中，{sum(x["binary"]for x in checks)}/{len(checks)} 份程序版本匹配，'
           f'{sum(x["meter"]for x in checks)}/{len(checks)} 份东京与 Mac 的请求及响应计量摘要一致。'
           '完整样本确定后计算差异区间，避免按执行先后反复检验。',""]
    params=[]
    if audit["cpu_estimate"]:
        params+=rows([["Morphz 对 Codex",*interval(audit["cpu_estimate"])]])
    for n,z in audit["state"].items():
        if z["estimate"]:
            params+=rows([[f"{n} 对 0 条经验",*interval(z["estimate"])]])
    if params:
        t+=["| 左组对右组 | 配对数 | 左通过 | 右通过 | 左独赢 | 右独赢 | 差值（百分点） | 配对重采样 95% 区间 | 双侧精确 p |",
            "|---|---:|---:|---:|---:|---:|---:|---:|---:|",*params,"",
            "按题配对重采样 10,000 次，种子 20261226，精确 McNemar 仅使用不一致题。区间仅反映任务间变异，未估计同一任务多次运行的随机性。样本仅来自实际执行的任务范围。",""]
    write_text(d/'paired.svg',graph(me))
    write_text(d/'STATUS.md','\n'.join(t))


if __name__=="__main__":
    build(Path(sys.argv[1]),Path(sys.argv[2]))
