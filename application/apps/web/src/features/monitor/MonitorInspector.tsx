import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { X } from 'lucide-react';
import { useRailPopover } from './useRailPopover.js';
import { formatTime } from "../../i18n/format.js";
import { t, useLocale } from "../../i18n/index.js";
import { Tooltip } from "../../ui/Tooltip.js";
import { formatContextCapacity } from "../../../../../packages/core/src/context-usage.js";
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
type Props = { projectId: string; conversationId?: string; online: boolean };

export function createMonitorInspectorContribution({ scopeKey, ...props }: Props & {
  scopeKey: string;
}): InspectorPanelContribution {
  return {
    id: "monitor", appId: "morphz.monitor", icon: "activity",
    label: t("monitor.appTitle"), tooltip: t("monitor.inspectorTooltip"),
    render: () => <MonitorInspector key={scopeKey} {...props} />,
  };
}

function time(row: MonitorTokenAttempt) {
  const date = new Date(row.timestamp);
  return Number.isNaN(date.getTime()) ? "—" : formatTime(date, { timeStyle: "medium", hour12: false });
}

function sample(row: MonitorTokenAttempt, rates: Parameters<typeof rateHint>[0]) {
  const ratio = monitorCacheRatio(row.cachedInputTokens, row.inputTokens);
  const cached = ratio === null ? null : row.cachedInputTokens;
  const missed = cached === null ? null : row.inputTokens - cached;
  // Unknown cache counters are not measured misses. Rates are per million tokens in the user's chosen unit.
  const [miss, hit, output] = rates;
  const cost = missed === null || cached === null ? null :
    (missed * miss + cached * hit + row.outputTokens * output) / 1_000_000;
  const label = t("monitor.sampleAriaLabel", {
    time: time(row),
    model: row.model,
    ratio: ratio === null ? t("monitor.notReported") : percent(ratio),
    input: count.format(row.inputTokens),
    missed: display(missed),
    output: display(row.outputTokens),
    cost: formatCost(cost),
  });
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
          setNote(t('monitor.noteMismatch'));
          return;
        }
        setNote(result);
      } catch (error) {
        if (signal.aborted) return;
        const status = (error as { status?: number } | null)?.status;
        setNote(status === 403 ? t('monitor.noteForbidden') : t('monitor.noteUnavailable'));
      }
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [available, contextId, projectId, sessionId, usageEventId, key]);
  if (!available) return t('monitor.noteNotAvailable');
  return note;
}

function RequestDetails({ projectId, contextId, row, anchor, dismiss }: {
  projectId: string; contextId: string; row: Sample; anchor: HTMLButtonElement; dismiss(): void;
}) {
  useLocale();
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
  const text = typeof note === 'string' ? note : !detail ? t('monitor.noteLoading') :
    detail.annotation || t('monitor.noteEmpty');
  return <PopoverSurface ref={surface} className="monitor-mini-note" popover="auto" role="dialog" aria-label={t('monitor.requestDetailAria')}
    onToggle={event => { if (!event.currentTarget.matches(':popover-open')) dismiss(); }}
    onKeyDown={event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }}>
    <div className="monitor-mini-note-head"><time>{time(row)}</time><b>{row.model}</b>
      <Button variant="ghost" size="xs" aria-label={t('monitor.closeRequestDetail')} onClick={close}><X size={14}/></Button>
    </div>
    <div>
      {t('monitor.requestDetailLine2', { input: display(row.inputTokens), output: display(row.outputTokens) })}
      {row.reasoningTokens > 0 && t('monitor.includingReasoning', { count: display(row.reasoningTokens) })}<br/>
      {row.ratio === null ? t('monitor.noCacheBreakdown') :
        t('monitor.requestDetailLine1', { ratio: percent(row.ratio), cached: display(row.cached), missed: display(row.missed) })}
    </div>
    <span data-muted={!detail?.annotation}>{text}</span>
    {detail?.transport && <small>{t('monitor.localPolicy', { transport: detail.transport })}</small>}
    <span className="monitor-mini-quote">{t('monitor.costLine', { cost: formatCost(row.cost) })}<br/>{rateHint(row.rates)}</span>
  </PopoverSurface>;
}

function RateCard() {
  useLocale();
  const { series, seriesPeak, sampledPeak, liveTotalTps, displayTps, hasActiveLiveThreads } = useTelemetry();
  return <>
    <div className="monitor-rate-line"><span>{liveTotalTps > 0 ? t('monitor.live') : t('monitor.recent')} <b>{displayTps?.toFixed(1) ?? '—'}</b> tok/s</span><span>{t('monitor.peak60s')} {sampledPeak?.toFixed(1) ?? '—'}</span></div>
    <OscilloscopeChart compact series={series} peakTps={seriesPeak} hasActive={hasActiveLiveThreads}/>
  </>;
}

function MemoryCard({ conversationId }: { conversationId?: string }) {
  useLocale();
  const { data, failed, retry } = useMonitorMemory(conversationId);
  if (failed) return <p>{t('monitor.memoryReadFailed')}<Button variant="ghost" size="xs" onClick={() => void retry()}>{t('monitor.retry')}</Button></p>;
  if (!data) return <p>{t('monitor.memoryLoading')}</p>;
  const { memRatio, memTone, hardLimit, estimated } = contextGauge(data);
  const used = data.pressure.estimatedTokens;
  const limit = hardLimit > 0 ? hardLimit : null;
  return <div className="monitor-memory-line">
    <ContextRing ratio={memRatio} tone={memTone} label={limit && used != null ? `${Math.round(memRatio*100)}%` : '—'}/>
    <div><Tooltip label={`${used == null ? '—' : display(used)} / ${limit == null ? '—' : display(limit)} Token`}>
      <b>{used == null ? '—' : `${estimated ? '≈ ' : ''}${formatContextCapacity(used)}`} / {limit == null ? '—' : formatContextCapacity(limit)}</b>
    </Tooltip>
      <div>{t('monitor.memoryMeta', { frames: display(data.pressure.activeFrames), observations: display(data.pressure.activeObservations) })}</div>
    </div>
  </div>;
}

function CacheWindow({ data, projectId, conversationId }: { data: MonitorTokensSnapshot; projectId: string; conversationId?: string }) {
  useLocale();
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
  const total = inspected?.totalTokens ?? totals.totalTokens;
  const reasoning = inspected?.reasoningTokens ?? totals.reasoningTokens;
  const scale = (value:number) => ({height:`${value/peak*100}%`});
  const cards: Record<Metric, React.ReactNode> = {
    memory: <MetricCard key="memory" id="memory"><MemoryCard conversationId={conversationId}/></MetricCard>,
    rate: <MetricCard key="rate" id="rate"><RateCard/></MetricCard>,
    cache: <MetricCard key="cache" id="cache">
    <div className="monitor-mini-headline">
      <strong>{inspected ? inspected.ratio === null ? t('monitor.notReported') : percent(inspected.ratio) : percent(totals.cacheHitRatio)}</strong>
      <span>{inspected ? `${pin ? t('monitor.statusLocked') : t('monitor.statusCurrent')} · ${time(inspected)}` : t('monitor.recentCalls', { count: rows.length })}</span>
    </div>
    {current && <>
      <div className="monitor-mini-grid"><div className="monitor-mini-chart" style={track} role="group" aria-label={t('monitor.ratioChartAria')}>
        <CacheRatioArea rows={rows} current={current} />
        {rows.map(a => <Button unstyled key={a.eventId} type="button" {...inspect(a)} data-unknown={a.ratio===null} />)}
      </div></div>
      <div className="monitor-mini-point">
        <span>{inspected ? inspected.model : t('monitor.recentAt', { time: time(current) })}</span>
        <b>{inspected ? t('monitor.averageRate', { rate: percent(totals.cacheHitRatio) }) : current.ratio === null ? t('monitor.notReported') : percent(current.ratio)}</b>
      </div>
    </>}
    </MetricCard>,
    usage: current && <MetricCard key="usage" id="usage" extra={<span>{hits === null ? t('monitor.total') + ' ' + formatCompact(total) :
      t('monitor.usageExtra', { input: formatCompact(input), output: formatCompact(output) })}</span>}>
      <div className="monitor-mini-grid"><div className="monitor-mini-stack" style={track}>
        {rows.map(a => <Button unstyled key={a.eventId} type="button" {...inspect(a)}>
          {a.cached===null ? <i className="input" style={scale(a.inputTokens)}/> : <><i className="cached" style={scale(a.cached)}/><i className="missed" style={scale(a.missed!)}/></>}
          <i className="output" style={scale(a.outputTokens)}/>
        </Button>)}
      </div></div>
      <dl>{hits === null ? <>
        <div><dt><i className="input"/>{t('monitor.input')}</dt><dd>{display(input)}</dd></div>
        <div><dt><i className="output"/>{t('monitor.output')}</dt><dd>{display(output)}</dd></div>
        <div><dt>{t('monitor.ofWhichReasoning')}</dt><dd>{display(reasoning)}</dd></div>
      </> : <>
        <div><dt><i className="cached"/>{t('monitor.cacheHit')}</dt><dd>{display(hits)}</dd></div>
        <div><dt><i className="missed"/>{t('monitor.cacheMiss')}</dt><dd>{display(misses)}</dd></div>
        <div><dt><i className="output"/>{t('monitor.output')}</dt><dd>{display(output)}</dd></div>
      </>}</dl>
    </MetricCard>,
    cost: current && <MetricCard key="cost" id="cost" extra={<>
      <PriceSettings models={models} current={current.model} pricing={pricing} />
      <b>{inspected ? '' : t('monitor.costTotalPrefix')}{formatCost(inspected ? inspected.cost : subtotal)}</b>
    </>}>
      <div className="monitor-mini-grid"><div className="monitor-mini-cost" style={track}>
        <CostArea rows={rows} current={current}/>
        {rows.map(a => <Button unstyled key={a.eventId} type="button" {...inspect(a)} data-unknown={a.cost===null}/>)}
      </div></div>
    </MetricCard>,
    recent: current && <MetricCard key="recent" id="recent">
      <div className="monitor-mini-list">
        <div><h3>{t('monitor.time')}</h3><span>{t('monitor.cacheMiss')}</span><span>{t('monitor.cacheHitRate')}</span></div>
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
    {showWindow && !current && <p>{t('monitor.noModelCalls')}</p>}
    {showWindow && unknown>0 && <p>{t('monitor.unreportedCacheNote', { count: unknown })}</p>}
    {showWindow && current && <details><summary>{t('monitor.windowSummary', { count: rows.length })}</summary>
        <div>{t('monitor.costLine', { cost: formatCost(subtotal) })}{unknown > 0 && t('monitor.windowCostCounted', { count: priced.length })}</div>
        <div>{t('monitor.requestDetailLine2', { input: display(totals.inputTokens), output: display(totals.outputTokens) })}</div>
        <div>{t('monitor.cacheHit')} {display(totals.reportedAttempts ? totals.cachedInputTokens : null)} · {t('monitor.cacheMiss')} {display(totals.reportedAttempts ? totals.reportedInputTokens-totals.cachedInputTokens : null)}</div>
    </details>}
  </div>;
}

function MonitorInspector({ projectId, conversationId, online }: Props) {
  useLocale();
  const { failed, drop, order, hidden } = useMonitorLayout();
  const enabled = hidden.length < order.length;
  const { tokens: snapshot, connected, error, refresh } = useMonitorSource(projectId, online && enabled);
  return <section className="monitor-mini" aria-label={t('monitor.inspectorAria')} {...drop()}>
    <header><h2>{t('monitor.appTitle')}</h2><span data-live={online && connected && !error}>
      {!enabled ? t('monitor.statePaused') : !online ? t('monitor.offline') : error ? t('monitor.stateReadFailed') : !connected ? t('monitor.stateConnecting') : snapshot ? t('monitor.live') : t('monitor.stateLoading')}
    </span><LayoutEditor/></header>
    {failed && <p role="alert">{t('monitor.layoutSaveFailed')}</p>}
    {!enabled ? <p>{t('monitor.emptyLayoutHint')}</p> : !online ? <p>{t('monitor.offlineHint')}</p> : error ? <><p role="alert">{error}</p><Button onClick={() => void refresh()}>{t('monitor.retry')}</Button></> : snapshot ? <CacheWindow data={snapshot} projectId={projectId} conversationId={conversationId} /> : <p>{t('monitor.loadingRecentCalls')}</p>}
  </section>;
}
