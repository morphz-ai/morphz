"""Project a private run into user-readable benchmark tables without prompts or account data."""
from __future__ import annotations

from datetime import datetime,timedelta,timezone
from pathlib import Path
import sys
from benchmarks.paper_round2.paired_statistics import stats
from benchmarks.paper_round2.round2_costs import state_costs,harbor_costs,infrastructure
from benchmarks.paper_round2.ecs_resume import PILOTS, PARENT, REVISION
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


def long_horizon(record):
    data=record["curve"]
    assert len(data)==37 and data[-1]["weighted"]<800000
    x=lambda i:62+i*18.8
    y=lambda v:276-220*v/800000
    lines=['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 340" role="img" aria-labelledby="t d">',
           '<title id="t">ME-06 长任务累计加权用量</title>',
           '<desc id="d">37 轮连续交付，维护提示出现在第 15 和 32 轮。第 37 轮结束观测。</desc>',
           '<rect width="820" height="340" fill="white"/>',
           '<g font-family="system-ui,sans-serif" font-size="13" fill="#25394c">',
           '<text x="24" y="25" font-size="16" font-weight="bold">ME-06　连续任务的累计加权用量（万单位）</text>']
    for v in range(0,81,20):
        py=y(v*10000)
        lines.append(f'<path stroke="#dfe7ec" d="M62 {py}H765"/><text x="30" y="{py+4}">{v}</text>')
    for step in (0,5,10,15,20,25,30,35,37):
        lines.append(f'<text x="{x(step)}" y="299" text-anchor="middle">{step}</text>')
    points=" ".join(f'{x(p["step"]):.1f},{y(p["weighted"]):.1f}' for p in data)
    lines.append(f'<polyline points="62,276 {points}" fill="none" stroke-width="2.8" stroke="#136a7f"/>')
    for p in data:
        i=p['step']
        px,py=x(i),y(p['weighted'])
        if p['warning']:
            lines.append(f'<path stroke="#ba532d" d="M{px} {py}V276" stroke-dasharray="5 4"/>'
                         f'<circle cx="{px}" cy="{py}" r="5" fill="#ba532d"/>'
                         f'<text x="{px-7}" y="{py-14}" text-anchor="end">维护提示 · 第 {i} 轮</text>')
        if i>1 and p['rebuild']:
            lines.append(f'<path d="M{px} {py-5}l5 5-5 5-5-5z" fill="white" stroke="#136a7f" stroke-width="2"/>')
    lines.append(f'<text x="760" y="48" text-anchor="end" font-weight="bold">交付 {data[-1]["weighted"]/10000:.2f}</text>'
                 '<text x="62" y="325">已完成轮数</text><text x="464" y="325">◇ 上下文前缀重建　末段未触发下一次维护</text></g></svg>')
    return '\n'.join(lines)+'\n'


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
        if v["error"]=="VerifierTimeoutError":return "评分超时"
        if v["error"] or not v["valid"] or v["reward"] not in (0,1):return '无有效分'
        return int(v["reward"])
    pairs=[]
    skill_plan=read(d/"skills.lock.json") if (d/"skills.lock.json").exists() else None
    if skill_plan:
        for k,h in skill_plan["prior"].items():
            v=ecs["trials"][k]
            assert v["result"]==h and v["error"]=="ValueError" and not v["valid"]
            assert not v["launch"] and not v.get("wire_count") and k not in s["ecs"]
    for job in plan["jobs"]:
        n=job["rank"]
        tag="p1-15s-" if n==15 and skill_plan else f'p1-{n:02d}-'
        if n in PILOTS:
            assert all(tag+k not in ecs["trials"] for k in ("morphz","codex"))
            pairs.append([n,job["task"],"—","—","预试已完成，不重复执行"])
            continue
        missing=job["missing"] if n!=53 else None
        if missing:
            reason={"security":"安全范围","live_process_modification":"运行中进程修改",
                    "cryptanalysis":"密码分析","music_source":"音乐来源限制","biological_scope":"生物双用途范围"}[missing]
            pairs.append([n,job["task"],"—","—",reason])
            continue
        x,y=[get(tag+k) for k in ("morphz","codex")]
        if all(z not in ("待跑", "进行中") for z in (x,y)):
            l,r=[ecs["trials"][tag+k] for k in ("morphz","codex")]
            assert l["task_checksum"] and l["task_checksum"]==r["task_checksum"]
            assert l["evidence"]["agent/instruction.md"]==r["evidence"]["agent/instruction.md"]
            if n==15 and skill_plan:
                assert l['skill']==r['skill']==skill_plan['skill']
        parallel=[k for k in ("morphz","codex") if ecs["trials"].get(tag+k,{}).get("ctr_overlap")]
        pairs.append([n,job["task"],x,y,("16 核独占" if n in (53,61) else "常规批次")
                      +" · "+(PARENT if n==53 else REVISION)[:9]+(" · 评分权限受阻" if n==61 else "")
                      +(" · 原生技能注册" if n==15 and skill_plan else "")
                      +(" · 与第 17 题并发（"+"、".join(parallel)+"）" if parallel else "")])
    completed=[(x,y)for _,_,x,y,_ in pairs if type(x)==type(y)==int]
    scored=sum(type(i)==int for r in pairs for i in r[2:4])
    missing_scores=[(r[0],arm,v) for r in pairs for arm,v in zip(("Morphz","Codex"),r[2:4])
                    if v in ("评分超时","无有效分")]
    audit=stats(m,pairs,ecs)
    if ecs.get("continuation"):
        assert fingerprint(d/"continuation.lock.json")==ecs["continuation"]
        assert fingerprint(d/"compose.lock.json")==ecs["compose"]
    costs=state_costs(list(lines(a/"state.jobs.jsonl")),read(d/"training.json"))
    costs["harbor"]=harbor_costs(ecs,s["ecs"])
    costs["cloud"]=infrastructure(ecs)
    save(d/"usage.json",costs)
    u=s["total"]
    title=f'数据截至北京时间 2026-{stamp}，东京主机快照采于 {tstamp(ecs["epoch"])}。'
    t=['# Morphz 第二轮实测进度','',title,'',
       f'- ME-06 长任务通过 37/37 轮，出现 2 次维护提示。三项目小样本对照两组各通过 3/3。',
       f'- ME-07 已启动 {st["started"]}/600 个独立留出测试，已完成 {st["ended"]} 个。协议评分通过 {st["raw_passed"]}/{st["scored"]}，其中全程计量核验组通过 {st["passed"]}/{st["valid"]}。',
       f'- ME-08 正式批次已结束 {scored+len(missing_scores)}/102 次作答，有 {scored} 个有效单侧评分，{len(completed)}/51 对有双侧有效分。CPU 数据集共 63 题，另有 3 道只做过预试，9 道范围外。GPU 版增加的 3 道 H100 题未纳入 CPU 分母。',
       '- ME-09 独立与共享各通过 83/83 条指令。按相同进度累计，共享组加权用量为独立组的 2.57 倍。','',
       '本页汇总本轮独立实验。[方法与证据边界](README.md)说明协议、缺项、口径和已知限制。','',
       '## ME-07 经验量消融','',
       '每格为通过数 / 全程计量核验数，每个领域每个经验量计划 50 题。下表仅核对执行进度。版本切换后，跨版本的通过率差不能用于推断经验收益。','',
       '| 领域 | 已确认训练条数 | 0 | 10 | 30 | 100 |','|---|---:|---:|---:|---:|---:|']
    for domain in DOMAINS:
        count=sum(l.split()[0].isdigit() and l.split()[1]=='True' for l in (m/f'me07-train1-{domain}.log').read_text().splitlines() if len(l.split())>1)
        receipt=m/f'train1/{domain}/{domain}-morphz-training-receipt.json'
        if receipt.exists() and read(receipt).get("passed"):count=str(count)+'（重载通过）'
        t.extend(rows([[domain,count,*[str(x["passed"])+" / "+str(x["valid"]) if x["valid"] else '待计分' for x in st["cells"] if x["domain"]==domain]]]))
    if st["scored"]>st["valid"]:
        t+=["",f'有 {st["scored"]-st["valid"]} 个任务取得协议分数，但请求计量不完整。保留原始分数，主分析沿用全程计量核验标准。下方另列按协议评分的敏感性分析。']
    t+=["","## 分版本核算","","留出任务按实际执行二进制分组。三领域训练一次，按各前缀累积。下列每成功题的分子包含同组已结束的失败任务，分母为全程核验的通过数。最后一列另计三个领域的全部前缀训练，用于比较各自从头开始部署的情形。共享的训练不能在总账上重复相加。","",
        "| 版本 | 经验 | 已结束 / 计划 | 通过 / 核验 | 平均体验分 | Agent 命中率 | Agent 每成功题 | 含模拟和评审每成功题 | Agent 含训练每成功题 |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for rec in costs["arms"]:
        ag=rec["agent"]
        t+=rows([[rec["commit"][:9],rec["experience"],f'{ag["tasks"]}/{rec["planned"]}',f'{ag["passed"]}/{rec["scored"]}',
                 fmt(rec["ux"]),f'{ag["hit"]:.2%}' if ag["hit"] is not None else "未知",
                 fmt(ag["per_success"]),fmt(rec["all"]["per_success"]),fmt(rec["amortized_agent_per_success"])]])
    t+=["","终端对照的版本列指同题 Morphz 的版本，Codex CLI 均为 0.180.0。各组未全部结束前，两个系统已完成的任务集合可能不同。","",
        "| 批次 | 版本 | 系统 | 已结束 / 计划 | 通过 / 核验 | 命中率 | 加权单位 | 每成功题 |",
        "|---|---|---|---:|---:|---:|---:|---:|"]
    for rec in costs["harbor"]:
        h=rec["all"]
        t+=rows([[rec["phase"],rec["commit"][:9],rec["arm"],f'{h["tasks"]}/{rec["plan"]}',f'{h["passed"]}/{rec["valid"]}',
                  f'{h["hit"]:.2%}' if h["hit"] is not None else "未知",fmt(h["weighted"]),fmt(h["per_success"])]])
    if (d/'staging-diagnostic.json').is_file():
        diag=read(d/'staging-diagnostic.json')
        for arm in ("morphz","codex"):
            v=diag[arm]
            assert v['valid'] and not v['error'] and v["source_result"]==ecs["trials"]['p1-61-'+arm]['result']
            assert v["raw_reward"]==get('p1-61-'+arm)==0 and v["separate_reward"]=={"reward":1.0}
        t+=["","第 61 题首次评分均因文件权限问题中止。两份原始回执虽返回 0，均不能据此判断模型解题失败。"
            "[独立核验](staging-diagnostic.json)只读取原始交付物，更正目录权限后，两边均通过 3/3 项业务检查，分别得 1。"
            "主表保留首次原始分，补验不参与计分。"]
    if skill_plan:
        t+=["","第 15 题首次调度时 Harbor 在 Agent 启动前拒绝了两侧的技能适配器。两次均无模型请求和得分。"
            "原始失败保留在[技能修订记录](skills.lock.json)中。以两侧首次真正启动的正式作答为准。"]
    if missing_scores:
        t+=["","以下已结束的作答缺少有效分数。保留时间和用量，缺分不补零。配对检验只使用双侧均有有效分数的题。",""]
        t.extend(f"- 第 {n} 题，{arm} {why}。" for n,arm,why in missing_scores)
    cloud=costs["cloud"]
    if cloud:
        t+=["",f'东京机按配置报价与运行时段估算约 {cloud["estimate"]:.2f} 元。主机累计发送约 {cloud["tx_gib"]:.2f} GiB，'
             '其中可能含内网流量。估算未含公网流量、停机后保留的存储费用及变配过渡时间。以下仅作预算参考，实际扣费未知。',"",
             "| vCPU | 开始 | 结束或采样 | 小时 | 元 / 小时 | 估算元 |","|---:|---|---|---:|---:|---:|"]
        for w in cloud["windows"]:
            t+=rows([[w["cpu"],tstamp(w["start"]),tstamp(w["end"])+("" if w["closed"] else " 采样"),
                      fmt(w["seconds"]/3600),w["hourly"],fmt(w["cny"])]])
    t+=['','## ME-08 容器预试' ,'','本表全部排除在正式统计以外。耗时含环境准备、执行和评分。资源列为同一采样时刻所有关联容器内存之和的最大观测值。','',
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
    write_text(d/'long-horizon.svg',long_horizon(me["me06-resource"]))
    t+=['','## ME-06 长任务交付','','![长任务累计加权用量](long-horizon.svg)','',
        '## 相同进度下的 ME-09 双会话对照' ,'','![双会话累计加权用量](paired.svg)','',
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
    if u.get("known_subtotal"):
        t+=rows([usage_row("计量完整的请求小计","—",u["known_subtotal"])])
    t+=['',f'全链路计量包含预试、已结束的失败请求和在途任务已结算部分，共 {u["requests"]:,} 次收尾，另有 {s["in_flight"]} 次待回执。缺失供应商 ID {u["missing_id"]} 次，HTTP 非 200 共 {u["non200"]} 次，模型或推理档位未确认 {u["unknown_model"]} 次，缓存写入量未上报 {u["missing"]["write"]} 次。模型实际费用和剩余额度未知。','',
        '## ME-08 正式清单','','同一列的 0 表示评分器明确返回零。尚未执行、尚无合法评分和范围外的题单列。','',
        '| 顺序号 | 官方任务 | Morphz | Codex | 批次或缺项原因 |','|---:|---|---:|---:|---|',*rows(pairs),'']
    if "reverse-shared" in me:
        a1,a2=[me["reverse-"+k] for k in ("shared","isolated")]
        t+=["","## ME-09 顺序核查","",
            f'首组结果出来后追加一轮，先共享、后隔离。共享通过 {a1["passed"]}/{a1["planned"]}，'
            f'隔离通过 {a2["passed"]}/{a2["planned"]}。按本轮权重计算，两者用量比为 '
            f'{a1["usage"]["weighted"]/a2["usage"]["weighted"]:.2f}。与首组分别报告。',""]
        write_text(d/"reverse.svg",graph({"me09-concurrent-shared":a1,"me09-concurrent-isolated":a2}))
        t+=["![反向次序补充核查](reverse.svg)",""]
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
        params+=rows([["Morphz 35985f3ae 对 Codex（原始）",*interval(audit["cpu_estimate"])]])
    if audit.get("cpu_staged_estimate"):
        params+=rows([["Morphz 35985f3ae 对 Codex（修正交接后）",*interval(audit["cpu_staged_estimate"])]])
    notes=[]
    for rec in costs["contrasts"]:
        label=f'{rec["commit"][:9]} · {rec["experience"]} 对 {rec["base"]} 条'
        params+=rows([[label,*interval(rec["estimate"])]])
        if rec["scored_sensitivity"]:
            params+=rows([[label+"（协议评分）",*interval(rec["scored_sensitivity"])]])
        v=rec["break_even"]
        if v:
            payoff=(f'约需 {v["attempts"]:,} 次任务摊平' if v["attempts"] is not None else "按观测均值无法摊平")
            direction="节省" if v["saved_per_attempt"]>=0 else "增加"
            l,r=rec["agent"]
            notes.append(f'- {label}。同一组 {rec["eligible"]} 道题上，每成功题的 Agent 加权用量分别为 '
                         f'{fmt(l["per_success"])} 和 {fmt(r["per_success"])}。每次尝试平均{direction} '
                         f'{abs(v["saved_per_attempt"]):,.1f} 个单位，追加训练 {v["extra_weighted"]:,.1f} 个单位，{payoff}。')
    if params:
        t+=["| 左组对右组 | 配对数 | 左通过 | 右通过 | 左独赢 | 右独赢 | 差值（百分点） | 配对重采样 95% 区间 | 双侧精确 p |",
            "|---|---:|---:|---:|---:|---:|---:|---:|---:|",*params,"",
            "按题配对重采样 10,000 次，种子 20261226，精确 McNemar 仅使用不一致题。区间仅反映任务间变异，未估计同一任务多次运行的随机性。样本仅来自实际执行的任务范围。",""]
    if notes:
        t+=["### 训练用量摊销","","只计 Agent，同一版本同一题集按尝试求均值，保留失败。假设领域构成、任务难度和命中率延续。","",*notes,""]
    write_text(d/'paired.svg',graph(me))
    write_text(d/'STATUS.md','\n'.join(t))


if __name__=="__main__":
    build(Path(sys.argv[1]),Path(sys.argv[2]))
