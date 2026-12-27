"""Offline, de-identified accounting for the frozen paired cost-22 snapshot."""
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median
import json
import sys

from .paired_statistics import ledger_by_task, wire_signature
from .reconcile_live import read, lines, save, fingerprint
from .terminal_results import label, ARMS
from .usage_events import check, signature


def stage(rows, lo=0, hi=None):
    """Half-open minutes since the first request of the corresponding arm."""
    origin = rows[0]["t"]
    part = [(i, r) for i,r in enumerate(rows) if lo*60 <= r["t"]-origin
            and (hi is None or r["t"]-origin < hi*60)]
    gaps = [r["t"]-rows[i-1]["t"]-rows[i-1]["elapsed"] for i,r in part if i]
    att = [r["usage"]["attribution"] for _,r in part if r["usage"].get("attribution")]
    total = sum(r["usage"]["input_tokens"] for _,r in part)
    cached = sum(r["usage"]["input_tokens_details"]["cached_tokens"] for _,r in part)
    output = sum(r["usage"]["output_tokens"] for _,r in part)
    return dict(minutes=[lo,hi], count=len(part), first=part[0][0]+1 if part else None,
                last=part[-1][0]+1 if part else None, gap_n=len(gaps),
                median_gap_s=round(median(gaps),3) if gaps else None,
                next_within_2s=sum(0<=g<=2 for g in gaps), attributed=len(att),
                single_function=sum(sum(k.startswith("fc_") for k in x["items"])==1 for x in att),
                input=total, cached=cached, output=output, weighted=round(total-.95*cached+5*output,2))


def arm_detail(rows):
    inp = [r["usage"]["input_tokens"] for r in rows]
    attr = [(i,r["usage"]["attribution"]) for i,r in enumerate(rows)
            if r["usage"].get("attribution")]
    tools = [a.get("request_fields",{}).get("tools") for _,a in attr]
    first = rows[0]["usage"]
    attribution = first["attribution"]
    assert first["input_tokens"] == sum(v["input_tokens"] for k in ("items","request_fields")
                                        for v in attribution.get(k,{}).values())
    drops = [dict(before_index=i, before=x, after=y) for i,(x,y) in enumerate(zip(inp,inp[1:]),1) if x>y]
    return dict(requests=len(rows), adjacent=len(rows)-1, peak_input=max(inp),
                decreases=drops, attributed=len(attr), tool_field_n=sum(t is not None for t in tools),
                tool_input_counts=dict(Counter(t["input_tokens"] for t in tools if t is not None)),
                first_input=inp[0], first_tools=tools[0]["input_tokens"] if tools[0] is not None else None,
                first_cached_tools=tools[0]["cached_tokens"] if tools[0] is not None else None,
                repeated_payloads=len(rows)-len({r["sha"] for r in rows}),
                non_200=sum(r["status"]!=200 for r in rows))


def aggregate(records):
    q = [sum(r[k]["requests"] for r in records) for k in ARMS]
    return dict(tasks=len(records), requests=q, net=q[0]-q[1],
                ratio=q[0]/q[1] if q[1] else None,
                higher=sum(r["diff"]>0 for r in records),
                lower=sum(r["diff"]<0 for r in records),
                positive=sum(max(0,r["diff"]) for r in records),
                negative=sum(min(0,r["diff"]) for r in records))


def decompose(pair):
    """Split count × mean into symmetric terms, not a causal counterfactual."""
    left, right = [pair[k] for k in ARMS]
    n, m = left["requests"], right["requests"]
    x, y = left["weighted"]/n, right["weighted"]/m
    count, intensity = (n-m)*(x+y)/2, (x-y)*(n+m)/2
    gap = left["weighted"]-right["weighted"]
    assert abs(count+intensity-gap) < .001
    return dict(mean=[x,y], count_term=count, per_request_term=intensity,
                count_share=count/gap if gap else None)


def plot(bins):
    """Equal-width six-minute intervals on a common time axis."""
    chart=['<svg xmlns="http://www.w3.org/2000/svg" width="944" height="378" viewBox="0 0 944 378" role="img" aria-labelledby="title desc">',
           '<title id="title">第 17 题的请求时间分布</title>',
           '<desc id="desc">每组六分钟，按两端各自第一笔请求对齐。第 216 至 246 分钟，Morphz 98 次，Codex 14 次。</desc>',
           '<rect width="944" height="378" rx="10" fill="#fcfcfa"/>',
           '<g font-family="system-ui,sans-serif" fill="#152c38">',
           '<text x="28" y="34" font-size="20" font-weight="600">第 17 题 · 每 6 分钟发起的模型请求</text>',
           '<text x="28" y="61" font-size="14">从各自首笔请求开始计时。阴影区间为观察数据后选取的 30 分钟。</text>']
    colors=["#126854","#4559a2"]
    for i,(name,v) in enumerate(zip(("Morphz","Codex"),bins)):
        assert len(v)==49 and max(v)<=30
        y = 189 + 132*i
        chart.append(f'<rect x="699" y="{y-100}" width="80" height="100" fill="#f7e6bd"/>')
        for tick in (0,15,30):
            h=y-tick*3
            chart.append(f'<path d="M123 {h}H907" stroke="#cfdadb"/>')
            chart.append(f'<text x="115" text-anchor="end" y="{h+4}" font-size="12">{tick}</text>')
        chart.append(f'<text x="24" y="{y-45}" font-size="15" font-weight="600" fill="{colors[i]}">{name}</text>')
        chart.append(f'<text x="24" y="{y-24}" font-size="13">{sum(v)} 次</text>')
        chart.append(f'<text x="739" text-anchor="middle" y="{y-106}" font-size="14" font-weight="600">{sum(v[36:41])} 次</text>')
        for j,height in enumerate(v):
            if height:
                chart.append(f'<rect x="{125+j*16}" y="{y-height*3}" width="12" height="{height*3}" fill="{colors[i]}"><title>{j*6}–{(j+1)*6} 分钟，{height} 次</title></rect>')
    for i in (0,60,120,180,216,246,288):
        chart.append(f'<text x="{123+i*16//6}" y="344" font-size="13" text-anchor="middle">{i}</text>')
    chart.append('<text x="515" y="369" font-size="13" text-anchor="middle">经过时间（分钟）</text></g></svg>')
    return "\n".join(chart)+"\n"


def audit(m,d):
    source=m/"analysis"
    raw=source/"harbor-evidence"
    ledger=ledger_by_task(m)
    tools=read(d/"tools-22.json")["tasks"]
    snapshot=read(d/"cost-22.json")
    paired=snapshot["tasks"]
    checkpoint=read(d/"terminal-pause.json")["tasks"]
    assert len(paired)==len(tools)==22
    assert {str(t["rank"]) for t in paired}==set(tools)
    events=defaultdict(list)
    for k,*event in lines(source/"ecs.usage.jsonl"):
        events[k].append(event)
    detail=[]
    intervals={}
    bins=[]
    full_wire=defaultdict(list)
    for t in paired:
        n=t["rank"]
        tlog=checkpoint[str(n)]
        assert tlog["commit"].startswith("35985f3ae") and tlog["phase"]=="p1"
        selected=tools[str(n)]["selected"]
        item=dict(rank=n,task=t["task"],scores=t["scores"],selected=selected)
        for pos,arm in enumerate(ARMS):
            tag=label(n,arm)
            p=raw/"receipts"/(tag+".jsonl")
            assert tlog[arm]["receipt_sha256"]==fingerprint(p)
            assert tlog[arm]["valid"] and tlog[arm]["reward"]==t["scores"][pos]
            rows=sorted(lines(p),key=lambda r:r["t"])
            assert len(rows)==t[arm]["requests"]==len(ledger[tag])
            assert len({r["id"] for r in rows})==len(rows)
            assert all(r["returned"]=="gpt-6.3-astra" and r["effort"]=="high" for r in rows)
            copied=[dict(digest=r["sha"], id=r["id"], model=r["returned"],effort=r["effort"],
                         http=r["status"],input=r["usage"]["input_tokens"],
                         cached=r["usage"]["input_tokens_details"]["cached_tokens"],
                         output=r["usage"]["output_tokens"],
                         reasoning=r["usage"]["output_tokens_details"]["reasoning_tokens"]) for r in rows]
            assert wire_signature(copied)==wire_signature(ledger[tag])
            full_wire[arm].extend(copied)
            item[arm]=arm_detail(rows)
            if n==17:
                intervals[arm]=[stage(rows,l,h) for l,h in
                                [(0,180),(180,240),(240,None),(216,246)]]
                assert sum(t["count"] for t in intervals[arm][:3])==len(rows)
                bins.append([stage(rows,i,i+6)["count"] for i in range(0,294,6)])
                assert sum(bins[-1])==len(rows) and sum(bins[-1][36:41])==intervals[arm][-1]["count"]
            if n in (13,18):
                report=raw/"trials"/tag/"verifier/ctrf.json"
                assert fingerprint(report)==tlog[arm]["files"]["verifier/ctrf.json"]
                tests=read(report)["results"]["summary"]
                item[arm]["verifier_checks"]=[tests[k] for k in ("passed","tests")]
            if arm=="morphz":
                assert tools[str(n)]["wire_47"]==len(rows)
                e=events[tag]
                matched=check(e,ledger[tag])
                assert matched["matched"]==len(e)==len(rows)
                by_digest={v[0]:v for v in e}
                reasons=[by_digest[signature(r)][1] for r in copied]
                item["reasons"]=dict(Counter(reasons))
                item["retired_at"]=[i for i,k in enumerate(reasons,1) if k=="retired"]
                item["runtime_retries"]=sum(bool(v[3]) for v in e)
        item["diff"]=item["morphz"]["requests"]-item["codex"]["requests"]
        detail.append(item)
    passed=[t for t in detail if t["scores"]==[1,1]]
    failed=[t for t in detail if t["scores"]==[0,0]]
    assert len(passed)+len(failed)==len(detail)
    groups=dict(all=detail,passed=passed,failed=failed,passed_without_17=[r for r in passed if r["rank"]!=17],
                without_13_17_18=[r for r in detail if r["rank"] not in (13,17,18)],
                with_recall=[r for r in detail if r["selected"].get("recall")],
                multiple_recall=[r for r in detail if r["selected"].get("recall",0)>=2],
                with_rebase=[r for r in detail if r["retired_at"]])
    out=dict(order=list(ARMS), groups={k:aggregate(g) for k,g in groups.items()},
             rank17=intervals, tasks=sorted(detail,key=lambda t:-t["diff"]))
    diagnostics={}
    for arm in ARMS:
        wire=full_wire[arm]
        assert len({r["id"] for r in wire})==len(wire)
        diagnostics[arm]=dict(duplicate_payloads=len(wire)-len({r["digest"] for r in wire}),
            non_200=sum(r["http"]!=200 for r in wire), peak_input=max(r["input"] for r in wire),
            adjacent=sum(t[arm]["adjacent"] for t in detail),
            decreases=sum(len(t[arm]["decreases"]) for t in detail),
            attributed=sum(t[arm]["attributed"] for t in detail),
            first_tools_n=sum(t[arm]["first_tools"] is not None for t in detail))
    out["diagnostics"]=diagnostics
    out["rank17_six_minute_counts"]=bins
    out["decomposition"]={name:decompose(snapshot[name]) for name in ("all","both_pass")}
    (d/"request-17.svg").write_text(plot(bins))
    save(d/"request-audit.json",out)
    return out


if __name__=="__main__":
    audit(*map(Path,sys.argv[1:]))
