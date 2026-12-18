import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { X } from 'lucide-react';
import { useRailPopover } from './useRailPopover.js';
import { Tooltip } from "../../ui/Tooltip.js";
import {
  monitorCacheRatio,
  type MonitorTokensSnapshot,
  type MonitorRequestNote,
  type MonitorTokenAttempt,
} from "../../../../../packages/core/src/monitor.js";
import { applicationCall } from "../../application-transport.js";
import type { InspectorPanelContribution } from "../../host/inspector-contributions.js";
import { Button, PopoverSurface } from "../../components/ui/index.js";
import { percent } from "./MonitorCache.js";
import { PriceSettings, rateHint, useMonitorPricing, formatCost } from './MonitorPricing.js';
import { useMonitorSource, useMonitorMemory, useTelemetry } from "./MonitorSource.js";
import { ContextRing, OscilloscopeChart, contextGauge, formatCompact } from './ActivityMonitor.js';
import { LayoutEditor, MetricCard, useMonitorLayout, type Metric } from './MonitorLayout.js';
import "./monitor-inspector.css";

const count = new Intl.NumberFormat("en-US");
const clock = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hour12: false });
type Props = { projectId: string; conversationId?: string; online: boolean };

export function createMonitorInspectorContribution({ scopeKey, ...props }: Props & {
  scopeKey: string;
}): InspectorPanelContribution {
  return {
    id: "monitor", appId: "morphz.monitor", icon: "activity",
    label: "活动监视器", tooltip: "活动监视器 · 缓存命中率",
    render: () => <MonitorInspector key={scopeKey} {...props} />,
  };
}

function time(row: MonitorTokenAttempt) {
  const date = new Date(row.timestamp);
  return Number.isNaN(date.getTime()) ? "—" : clock.format(date);
}

function sample(row: MonitorTokenAttempt, rates: Parameters<typeof rateHint>[0]) {
  const ratio = monitorCacheRatio(row.cachedInputTokens, row.inputTokens);
  const cached = ratio === null ? null : row.cachedInputTokens;
  const missed = cached === null ? null : row.inputTokens - cached;
  // Unknown cache counters are not measured misses. Rates are per million tokens in the user's chosen unit.
  const [miss, hit, output] = rates;
  const cost = missed === null || cached === null ? null :
    (missed * miss + cached * hit + row.outputTokens * output) / 1_000_000;
  const label = `${time(row)} · ${row.model} · ${ratio === null ? '未报告' : percent(ratio)} · 输入 ${count.format(row.inputTokens)} · 未命中 ${display(missed)} · 输出 ${display(row.outputTokens)} · 模拟费用 ${formatCost(cost)}`;
  return { ...row, ratio, cached, missed, cost, label, rates };
}

type Sample = ReturnType<typeof sample>;
const display = (value: number | null) => value === null ? '—' : count.format(value);

function CacheRatioArea({ rows, current }: { rows: Sample[]; current: Sample }) {
  // Columns share their centres with the Token and cost charts. Missing samples
  // interrupt both fills; a single measured request still occupies its full slot.
  const runs: { start: number; end: number; line: string }[] = [];
  rows.forEach(({ ratio }, index) => {
    if (ratio === null) return;
    const x = index * 10 + 5;
    const y = (1 - ratio) * 100;
    const run = runs.at(-1);
    if (!run || run.end !== x - 5) {
      runs.push({ start: x - 5, end: x + 5, line: `M ${x - 5} ${y} H ${x}` });
    } else {
      // Horizontal tangents at the samples keep sharp drops exact without overshoot.
      run.line += ` c 4 0 6 ${y - (1 - rows[index - 1]!.ratio!) * 100} 10 ${y - (1 - rows[index - 1]!.ratio!) * 100}`;
      run.end = x + 5;
    }
  });
  const selectedX = rows.indexOf(current) * 10 + 5;
  return <svg className="monitor-mini-ratio" viewBox={`0 0 ${rows.length * 10} 100`} preserveAspectRatio="none" aria-hidden="true">
    {runs.map(({ start, end, line }) => {
      const edge = `${line} H ${end}`;
      return <g key={start}>
        <path className="missed" d={`${edge} V 0 H ${start} Z`} />
        <path className="cached" d={`${edge} V 100 H ${start} Z`} />
        <path d={edge} fill="none" stroke="currentColor" strokeWidth="1.75" vectorEffect="non-scaling-stroke" />
      </g>;
    })}
    {current.ratio !== null && <path d={`M ${selectedX} ${(1 - current.ratio) * 100} h .01`}
      stroke="currentColor" strokeLinecap="round" strokeWidth="6" vectorEffect="non-scaling-stroke" />}
  </svg>;
}

function CostArea({rows, current}: { rows: Sample[]; current: Sample }) {
  const id = useId();
  const peak = Math.max(0, ...rows.map(a => a.cost ?? 0)) || 1;
  const segments: {x:number; y:number}[][] = [];
  rows.forEach((a,i) => {
    if (a.cost === null) return;
    if (i === 0 || rows[i-1]?.cost === null) segments.push([]);
    segments.at(-1)!.push({x:i*10+5, y:55-50*a.cost/peak});
  });
  return <svg className="monitor-mini-area" viewBox={`0 0 ${rows.length*10} 60`} preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop stopColor="currentColor" stopOpacity=".32"/><stop offset="1" stopColor="currentColor" stopOpacity=".025"/></linearGradient></defs>
    {segments.map(points=>{
      const start=points[0]!.x;
      const line=points.length===1 ? `M ${start-3} ${points[0]!.y} h 6` : `M ${points.map(p=>`${p.x} ${p.y}`).join(' L ')}`;
      return <g key={start}>
        {points.length>1 && <path d={`${line} V 60 H ${start} Z`} fill={`url(#${id})`}/>}
        <path d={line} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke"/>
      </g>;
    })}
    {current.cost!==null && <path d={`M ${rows.indexOf(current)*10+5} ${55-50*current.cost/peak} h .01`} stroke="currentColor" strokeLinecap="round" strokeWidth="6" vectorEffect="non-scaling-stroke"/>}
  </svg>;
}

function useRequestNote(projectId: string, contextId: string, row?: Sample) {
  const [loaded, setLoaded] = useState<{ key: string; value: MonitorRequestNote | string }>();
  const sessionId = row?.sessionId;
  const usageEventId = row?.eventId;
  const available = sessionId && usageEventId?.startsWith('model_usage_');
  const key = JSON.stringify([projectId, contextId, sessionId, usageEventId]);
  const note = loaded?.key === key ? loaded.value : undefined;
  useEffect(() => {
    if (!available) return;
    const setNote = (value: MonitorRequestNote | string) => setLoaded({ key, value });
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const result = await applicationCall('monitor.read', {
          tab: 'request-note', projectId, sessionId, usageEventId,
        }, { signal }) as MonitorRequestNote;
        if (signal.aborted) return;
        if (result.tab !== 'request-note' || result.contextId !== contextId ||
            result.sessionId !== sessionId || result.usageEventId !== usageEventId) {
          setNote('注解与请求不匹配');
          return;
        }
        setNote(result);
      } catch (error) {
        if (signal.aborted) return;
        const status = (error as { status?: number } | null)?.status;
        setNote(status === 403 ? '无权读取请求注解' : '暂时无法读取请求注解');
      }
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [available, contextId, projectId, sessionId, usageEventId, key]);
  if (!available) return '该记录无可用注解';
  return note;
}

function RequestDetails({ projectId, contextId, row, anchor, dismiss }: {
  projectId: string; contextId: string; row: Sample; anchor: HTMLButtonElement; dismiss(): void;
}) {
  const trigger = useRef(anchor);
  const surface = useRef<HTMLDivElement>(null);
  const note = useRequestNote(projectId, contextId, row);
  useLayoutEffect(() => {
    const panel = surface.current!;
    trigger.current = anchor;
    panel.showPopover();
    return () => { if (panel.matches(':popover-open')) panel.hidePopover(); };
  }, [anchor]);
  useRailPopover(trigger, surface, true, 'outside');
  function close() {
    surface.current?.hidePopover();
    anchor.focus({ preventScroll: true });
    dismiss();
  }
  const detail = typeof note === 'object' ? note : null;
  const text = typeof note === 'string' ? note : !detail ? '读取请求注解…' :
    detail.annotation || '本次暂无公开注解';
  return <PopoverSurface ref={surface} className="monitor-mini-note" popover="auto" role="dialog" aria-label="调用详情"
    onToggle={event => { if (!event.currentTarget.matches(':popover-open')) dismiss(); }}
    onKeyDown={event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }}>
    <div className="monitor-mini-note-head"><time>{time(row)}</time><b>{row.model}</b>
      <Button variant="ghost" size="xs" aria-label="关闭调用详情" onClick={close}><X size={14}/></Button>
    </div>
    <div>命中率 {row.ratio === null ? '未报告' : percent(row.ratio)} · 命中 {display(row.cached)} · 未命中 {display(row.missed)}<br/>
      输入 {display(row.inputTokens)} · 输出 {display(row.outputTokens)}</div>
    <span data-muted={!detail?.annotation}>{text}</span>
    {detail?.transport && <small>本地策略 · {detail.transport}</small>}
    <span className="monitor-mini-quote">模拟费用 {formatCost(row.cost)}<br/>{rateHint(row.rates)}</span>
  </PopoverSurface>;
}

function RateCard() {
  const { series, seriesPeak, sampledPeak, liveTotalTps, displayTps, hasActiveLiveThreads } = useTelemetry();
  return <>
    <div className="monitor-rate-line"><span>{liveTotalTps > 0 ? '实时' : '最近'} <b>{displayTps?.toFixed(1) ?? '—'}</b> tok/s</span><span>60s 峰值 {sampledPeak?.toFixed(1) ?? '—'}</span></div>
    <OscilloscopeChart compact series={series} peakTps={seriesPeak} hasActive={hasActiveLiveThreads}/>
  </>;
}

function MemoryCard({ conversationId }: { conversationId?: string }) {
  const { data, failed, retry } = useMonitorMemory(conversationId);
  if (failed) return <p>暂时无法读取水位。<Button variant="ghost" size="xs" onClick={() => void retry()}>重试</Button></p>;
  if (!data) return <p>正在读取上下文…</p>;
  const { memRatio, memTone, hardLimit } = contextGauge(data);
  const used = data.pressure.estimatedTokens;
  const limit = hardLimit > 0 ? hardLimit : null;
  return <div className="monitor-memory-line">
    <ContextRing ratio={memRatio} tone={memTone} label={limit && used != null ? `${Math.round(memRatio*100)}%` : '—'}/>
    <div><Tooltip label={`${used == null ? '—' : display(used)} / ${limit == null ? '—' : display(limit)} Token`}>
      <b>{formatCompact(used)} / {formatCompact(limit)}</b>
    </Tooltip>
      <div>认知帧 {display(data.pressure.activeFrames)} · 观测 {display(data.pressure.activeObservations)}</div>
    </div>
  </div>;
}

function CacheWindow({ data, projectId, conversationId }: { data: MonitorTokensSnapshot; projectId: string; conversationId?: string }) {
  const { order, hidden } = useMonitorLayout();
  const visible = order.filter(id => !hidden.includes(id));
  const { attempts, totals } = data;
  const [hover, setHover] = useState<string>();
  const [pin, setPin] = useState<{ id: string; anchor: HTMLButtonElement }>();
  const pricing = useMonitorPricing();
  const models = [...new Set(attempts.map(row => row.model))];
  const rates = new Map(models.map(model => [model, pricing.read(model)]));
  const rows = attempts.map(row => sample(row, rates.get(row.model)!)).reverse();
  const priced = rows.filter(row => row.cost !== null);
  const subtotal = priced.length ? priced.reduce((sum, row) => sum + row.cost!, 0) : null;
  const pinned = rows.find(a => a.eventId === pin?.id);
  const inspected = pinned ?? rows.find(a => a.eventId === hover);
  useEffect(() => {
    if (pin && (!pinned || !pin.anchor.isConnected)) setPin(undefined);
  }, [pin, pinned, order, hidden]);
  const current = inspected ?? rows.at(-1);
  const unknown = rows.length - totals.reportedAttempts;
  const peak = Math.max(1,...rows.map(a=>a.inputTokens+a.outputTokens));
  const track = {width:`min(100%, ${rows.length*24}px)`};
  const inspect = (a: Sample) => ({
    'aria-label': a.label, 'aria-haspopup': 'dialog' as const,
    'aria-pressed': pinned === a, 'data-active': inspected === a,
    onPointerEnter: () => { if (!pin) setHover(a.eventId); },
    onPointerLeave: () => setHover(undefined),
    onFocus: () => { if (!pin) setHover(a.eventId); },
    onBlur: () => setHover(undefined),
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      setHover(undefined);
      setPin({ id: a.eventId, anchor: event.currentTarget });
    },
  });
  const hits = inspected ? inspected.cached : totals.reportedAttempts ? totals.cachedInputTokens : null;
  const misses = inspected ? inspected.missed : hits === null ? null : totals.reportedInputTokens - hits;
  const input = inspected?.inputTokens ?? totals.inputTokens;
  const output = inspected?.outputTokens ?? totals.outputTokens;
  const scale = (value:number) => ({height:`${value/peak*100}%`});
  const cards: Record<Metric, React.ReactNode> = {
    memory: <MetricCard key="memory" id="memory"><MemoryCard conversationId={conversationId}/></MetricCard>,
    rate: <MetricCard key="rate" id="rate"><RateCard/></MetricCard>,
    cache: <MetricCard key="cache" id="cache">
    <div className="monitor-mini-headline">
      <strong>{inspected ? inspected.ratio === null ? '未报告' : percent(inspected.ratio) : percent(totals.cacheHitRatio)}</strong>
      <span>{inspected ? `${pin ? '已锁定' : '本次'} · ${time(inspected)}` : `最近 ${rows.length} 次调用`}</span>
    </div>
    {current && <>
      <div className="monitor-mini-grid"><div className="monitor-mini-chart" style={track} role="group" aria-label="逐次命中率，从左到右由早到晚">
        <CacheRatioArea rows={rows} current={current} />
        {rows.map(a => <Button unstyled key={a.eventId} type="button" {...inspect(a)} data-unknown={a.ratio===null} />)}
      </div></div>
      <div className="monitor-mini-point">
        <span>{inspected ? inspected.model : `最近 · ${time(current)}`}</span>
        <b>{inspected ? `均值 ${percent(totals.cacheHitRatio)}` : current.ratio === null ? '未报告' : percent(current.ratio)}</b>
      </div>
    </>}
    </MetricCard>,
    usage: current && <MetricCard key="usage" id="usage" extra={<span>输入 {formatCompact(input)} · 输出 {formatCompact(output)}</span>}>
      <div className="monitor-mini-grid"><div className="monitor-mini-stack" style={track}>
        {rows.map(a => <Button unstyled key={a.eventId} type="button" {...inspect(a)}>
          {a.cached===null ? <i className="unknown" style={scale(a.inputTokens)}/> : <><i className="cached" style={scale(a.cached)}/><i className="missed" style={scale(a.missed!)}/></>}
          <i className="output" style={scale(a.outputTokens)}/>
        </Button>)}
      </div></div>
      <dl><div><dt><i className="cached"/>命中</dt><dd>{display(hits)}</dd></div>
        <div><dt><i className="missed"/>未命中</dt><dd>{display(misses)}</dd></div>
        <div><dt><i className="output"/>输出</dt><dd>{display(output)}</dd></div></dl>
    </MetricCard>,
    cost: current && <MetricCard key="cost" id="cost" extra={<>
      <PriceSettings models={models} current={current.model} pricing={pricing} />
      <b>{inspected ? '' : '合计 '}{formatCost(inspected ? inspected.cost : subtotal)}</b>
    </>}>
      <div className="monitor-mini-grid"><div className="monitor-mini-cost" style={track}>
        <CostArea rows={rows} current={current}/>
        {rows.map(a => <Button unstyled key={a.eventId} type="button" {...inspect(a)} data-unknown={a.cost===null}/>)}
      </div></div>
    </MetricCard>,
    recent: current && <MetricCard key="recent" id="recent">
      <div className="monitor-mini-list">
        <div><h3>时间</h3><span>未命中</span><span>命中率</span></div>
        {rows.slice(-6).reverse().map(a => <Button unstyled key={a.eventId} type="button" {...inspect(a)}>
          <time>{time(a)}</time><span className="monitor-mini-meter" data-unknown={a.ratio===null}><i style={{width:`${100*(a.ratio??0)}%`}}/></span>
          <span>{display(a.missed)}</span><b>{percent(a.ratio)}</b></Button>)}
      </div>
    </MetricCard>,
  };
  const showWindow = visible.some(id => id !== 'rate' && id !== 'memory');
  return <div className="monitor-mini-plots">
    {visible.map(id => cards[id])}
    {pin && pinned && <RequestDetails key={pin.id} row={pinned} anchor={pin.anchor} projectId={projectId}
      contextId={data.contextId} dismiss={() => { setHover(undefined); setPin(undefined); }}/>}
    {showWindow && !current && <p>当前上下文还没有模型调用记录。</p>}
    {showWindow && unknown>0 && <p>{unknown} 次未报告缓存，斜纹项不计入命中率与模拟费用。</p>}
    {showWindow && current && <details><summary>窗口合计 · {rows.length} 次</summary>
        <div>模拟费用 {formatCost(subtotal)}{unknown > 0 && `（已计 ${priced.length} 次）`}</div>
        <div>输入 {display(totals.inputTokens)} · 输出 {display(totals.outputTokens)}</div>
        <div>命中 {display(totals.reportedAttempts ? totals.cachedInputTokens : null)} · 未命中 {display(totals.reportedAttempts ? totals.reportedInputTokens-totals.cachedInputTokens : null)}</div>
    </details>}
  </div>;
}

function MonitorInspector({ projectId, conversationId, online }: Props) {
  const { failed, drop, order, hidden } = useMonitorLayout();
  const enabled = hidden.length < order.length;
  const { tokens: snapshot, connected, error, refresh } = useMonitorSource(projectId, online && enabled);
  return <section className="monitor-mini" aria-label="缓存监控" {...drop()}>
    <header><h2>活动监视器</h2><span data-live={online && connected && !error}>
      {!enabled ? '已暂停' : !online ? "离线" : error ? "读取失败" : !connected ? "等待连接" : snapshot ? "实时" : "读取中"}
    </span><LayoutEditor/></header>
    {failed && <p role="alert">无法保存布局，本次调整仅在当前窗口生效。</p>}
    {!enabled ? <p>点击「布局」添加监控指标。</p> : !online ? <p>连接恢复后自动更新。</p> : error ? <><p role="alert">{error}</p><Button onClick={() => void refresh()}>重试</Button></> : snapshot ? <CacheWindow data={snapshot} projectId={projectId} conversationId={conversationId} /> : <p>正在读取最近的模型调用…</p>}
  </section>;
}
