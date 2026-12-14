import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Cpu,
  HardDrive,
  Pause,
  Play,
  RefreshCw,
  Square,
} from "lucide-react";
import type {
  MonitorCockpitSnapshot,
  MonitorControlAction,
  MonitorSnapshot,
  MonitorTokenAttempt,
  MonitorTokensSnapshot,
} from "../../../../../packages/core/src/monitor.js";
import type { WorkspaceClient } from "../../client.js";
import {
  applicationCall,
  subscribeMonitorEvents,
} from "../../application-transport.js";
import { Button } from "../../components/ui/index.js";
import { cn } from "../../lib/utils.js";
import { CollectionSearch } from "../../CollectionSearch.js";
import {
  applyLiveMonitorEvent,
  buildOscilloscopeSeries,
  buildUnifiedProcessRows,
  isRunningProcess,
  mergeLiveUsage,
  computeLiveRate,
  type LiveThreadTelemetry,
  type MonitorProcessRow,
  type OscilloscopeBucket,
} from "./monitor-live-state.js";

import { CacheMetric, CacheRead, ThreadCacheDetails } from "./MonitorCache.js";

const MONITOR_WINDOW = 25;

function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

function formatCompact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString("en-US");
}

function formatElapsed(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function formatRowTime(iso: string | null | undefined, precise = false): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const seconds = `:${pad(date.getSeconds())}`;
  if (date.toDateString() === now.toDateString()) return time + seconds;
  const year = date.getFullYear() === now.getFullYear() ? "" : `${date.getFullYear()}/`;
  return `${year}${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${time}${precise ? seconds : ""}`;
}

function mergeTokenAttempts(
  existing: readonly MonitorTokenAttempt[],
  older: readonly MonitorTokenAttempt[],
): MonitorTokenAttempt[] {
  const seen = new Set(existing.map((item) => item.eventId));
  const merged = [...existing];
  for (const item of older) {
    if (!seen.has(item.eventId)) {
      seen.add(item.eventId);
      merged.push(item);
    }
  }
  return merged;
}

// Keep the visible rows and cursor together once the reader pages backwards.
// Snapshot refreshes continue to update the instruments above this drawer.
function MonitorHistory({
  head,
  projectId,
  online,
}: {
  head: MonitorTokensSnapshot;
  projectId: string;
  online: boolean;
}) {
  type HistoryPage = Pick<MonitorTokensSnapshot, "attempts" | "nextBeforeSequence">;
  const [history, setHistory] = useState<HistoryPage | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const region = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const page = history ?? head;
  const cancel = () => {
    request.current?.abort();
    request.current = null;
  };
  useEffect(() => {
    if (!online) setLoading(false);
    return cancel;
  }, [online]);

  async function loadOlder() {
    const before = page.nextBeforeSequence;
    if (!online || request.current || !before) return;
    const controller = new AbortController();
    request.current = controller;
    setHistory(page);
    setLoading(true);
    setError("");
    try {
      const older = (await applicationCall(
        "monitor.read",
        { tab: "tokens", projectId, limit: head.windowLimit, beforeSequence: before },
        { signal: controller.signal },
      )) as MonitorTokensSnapshot;
      if (controller.signal.aborted) return;
      if (older.contextId !== head.contextId) throw new Error("上下文已变化，请回到最新记录。");
      setHistory({
        attempts: mergeTokenAttempts(page.attempts, older.attempts),
        nextBeforeSequence: older.nextBeforeSequence,
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : "无法加载更早调用记录。");
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  }

  return (
    <section className="monitor-drawer" aria-label="模型调用历史明细">
      <div ref={region} className="monitor-table-region" role="region" tabIndex={0}>
        <table className="monitor-table monitor-history-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>模型</th>
              <th className="monitor-num">输入</th>
              <th className="monitor-num">缓存命中</th>
              <th className="monitor-num">输出</th>
              <th className="monitor-num">推理</th>
              <th className="monitor-num">总计</th>
            </tr>
          </thead>
          <tbody>
            {page.attempts.map((a) => (
              <tr key={a.eventId}>
                <td><time dateTime={a.timestamp}>{formatRowTime(a.timestamp, true)}</time></td>
                <td className="monitor-cell-primary" title={a.model}>{a.model}</td>
                <td className="monitor-num">{formatNumber(a.inputTokens)}</td>
                <td className="monitor-num">
                  <CacheRead input={a.inputTokens} cached={a.cachedInputTokens} format={formatNumber} />
                </td>
                <td className="monitor-num">{formatNumber(a.outputTokens)}</td>
                <td className="monitor-num">{formatNumber(a.reasoningTokens)}</td>
                <td className="monitor-num">{formatNumber(a.totalTokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!page.attempts.length && <span className="monitor-muted">暂无调用记录</span>}
      {error && <div className="monitor-banner is-error" role="alert">{error}</div>}
      {(history || page.nextBeforeSequence !== null) && (
        <div className="monitor-load-more">
          {page.nextBeforeSequence !== null && (
            <Button
              variant="secondary"
              size="sm"
              disabled={loading || !online}
              onClick={() => void loadOlder()}
            >
              {loading ? "加载中…" : "加载更早记录"}
            </Button>
          )}
          {history && (
            <Button
              size="sm"
              onClick={() => {
                cancel();
                setHistory(null);
                setLoading(false);
                setError("");
                region.current?.scrollTo({ top: 0 });
                region.current?.focus({ preventScroll: true });
              }}
            >
              回到最新
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

function OscilloscopeChart({
  series,
  peakTps,
  hasActive,
}: {
  series: readonly OscilloscopeBucket[];
  peakTps: number;
  hasActive: boolean;
}) {
  const uid = useId().replace(/:/g, "");
  const width = 620;
  const height = 148;
  const padX = 8;
  const padTop = 10;
  const padBottom = 18;
  const plotW = width - padX * 2;
  const plotH = height - padTop - padBottom;
  const maxVal = Math.max(20, peakTps * 1.15);

  const coords = useMemo(() => {
    const n = Math.max(2, series.length);
    return series.map((pt, i) => {
      const x = padX + (i / (n - 1)) * plotW;
      const yTotal = padTop + plotH - Math.min(1, pt.totalTps / maxVal) * plotH;
      const yReasoning = padTop + plotH - Math.min(1, pt.reasoningTps / maxVal) * plotH;
      return { x, yTotal, yReasoning, total: pt.totalTps, reasoning: pt.reasoningTps };
    });
  }, [series, maxVal, plotW, plotH]);

  const totalLine = coords
    .map((p, idx) => `${idx === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.yTotal.toFixed(1)}`)
    .join(" ");
  const baseLineY = (padTop + plotH).toFixed(1);
  const firstX = coords[0]?.x.toFixed(1) ?? String(padX);
  const lastPoint = coords[coords.length - 1];
  const lastX = lastPoint?.x.toFixed(1) ?? String(width - padX);
  const totalArea = `${totalLine} L${lastX},${baseLineY} L${firstX},${baseLineY} Z`;

  const reasoningLine = coords
    .map((p, idx) => `${idx === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.yReasoning.toFixed(1)}`)
    .join(" ");

  return (
    <svg
      className="monitor-oscilloscope"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="实时 Token 输出速率示波器"
    >
      <defs>
        <linearGradient id={`area-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--monitor-cyan, #22d3ee)" stopOpacity="0.34" />
          <stop offset="100%" stopColor="var(--monitor-cyan, #22d3ee)" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      {[0.25, 0.5, 0.75, 1].map((frac) => {
        const y = padTop + plotH * (1 - frac);
        return (
          <line
            key={frac}
            x1={padX}
            y1={y}
            x2={width - padX}
            y2={y}
            className="monitor-scope-grid"
          />
        );
      })}
      <path d={totalArea} fill={`url(#area-${uid})`} />
      <path d={reasoningLine} className="monitor-scope-reasoning" fill="none" />
      <path d={totalLine} className="monitor-scope-line" fill="none" />
      {lastPoint && (
        <circle
          cx={lastPoint.x}
          cy={lastPoint.yTotal}
          r={hasActive ? 4 : 2.5}
          className={hasActive ? "monitor-scope-dot is-live" : "monitor-scope-dot"}
        />
      )}
      <text x={padX} y={height - 3} className="monitor-scope-axis">
        -60s
      </text>
      <text x={width / 2} y={height - 3} textAnchor="middle" className="monitor-scope-axis">
        -30s
      </text>
      <text x={width - padX} y={height - 3} textAnchor="end" className="monitor-scope-axis">
        现在
      </text>
    </svg>
  );
}

function ContextRing({
  ratio,
  tone,
  label,
}: {
  ratio: number;
  tone: "ok" | "warn" | "critical";
  label: string;
}) {
  const r = 30;
  const circ = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(1, ratio));
  const dash = clamped * circ;
  return (
    <svg
      className="monitor-ring-svg"
      viewBox="0 0 76 76"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped * 100)}
      aria-label="上下文 Token 占用进度"
    >
      <circle cx="38" cy="38" r={r} className="monitor-ring-track" />
      <circle
        cx="38"
        cy="38"
        r={r}
        className={`monitor-ring-fill is-${tone}`}
        strokeDasharray={`${dash.toFixed(2)} ${circ.toFixed(2)}`}
        transform="rotate(-90 38 38)"
      />
      <text x="38" y="42" textAnchor="middle" className="monitor-ring-text">
        {label}
      </text>
    </svg>
  );
}

function MiniSparkline({ values }: { values: readonly number[] }) {
  if (values.length < 2) return null;
  const max = Math.max(10, ...values);
  const w = 52;
  const h = 16;
  const d = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * w;
      const y = h - 2 - (Math.min(v, max) / max) * (h - 4);
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg className="monitor-mini-spark" viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <path d={d} fill="none" />
    </svg>
  );
}

function LedSlots({ used, total }: { used: number; total: number }) {
  const cappedTotal = Math.max(1, Math.min(12, total));
  const cappedUsed = Math.max(0, Math.min(cappedTotal, used));
  return (
    <div className="monitor-led-row" aria-label={`${used}/${total}`}>
      {Array.from({ length: cappedTotal }).map((_, idx) => (
        <span
          key={idx}
          className={idx < cappedUsed ? "monitor-led is-on" : "monitor-led"}
        />
      ))}
    </div>
  );
}

export function ActivityMonitor({
  client,
  projectId,
  conversationId,
  active,
  onNotice,
}: {
  client: WorkspaceClient;
  projectId: string;
  conversationId?: string;
  active: boolean;
  onNotice?: (message: string) => void;
}) {
  const [cockpit, setCockpit] = useState<MonitorCockpitSnapshot | null>(null);
  // Consume each transport event once, outside React's replayable state updaters.
  const telemetry = useRef(new Map<string, LiveThreadTelemetry>());
  const [liveThreads, setLiveThreads] = useState(telemetry.current);
  const [buckets, setBuckets] = useState<
    Map<number, { output: number; reasoning: number; tool: number }>
  >(() => new Map());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [streamConnected, setStreamConnected] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busyControl, setBusyControl] = useState<string | null>(null);
  const [activeOnly, setActiveOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null);

  const pendingUsage = useRef(new Map<string, { contextId: string; attempt: MonitorTokenAttempt }>());
  const subscribed = useRef(false);
  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lifecycleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchCockpit = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!client.online || !subscribed.current) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      if (!opts?.silent) setLoading(true);
      setError("");
      const seq = ++reqSeqRef.current;
      try {
        const result = (await applicationCall(
          "monitor.read",
          {
            tab: "cockpit",
            projectId,
            ...(conversationId ? { conversationId } : {}),
            limit: MONITOR_WINDOW,
          },
          { signal: controller.signal },
        )) as MonitorSnapshot;
        if (seq !== reqSeqRef.current || controller.signal.aborted) return;
        if (result.tab === "cockpit") {
          let head = result;
          for (const pending of pendingUsage.current.values()) {
            if (pending.contextId === result.contextId) head = mergeLiveUsage(head, pending.attempt);
          }
          setCockpit(head);
          setNowMs(Date.now());
        }
      } catch (err) {
        if (controller.signal.aborted || seq !== reqSeqRef.current) return;
        setError(err instanceof Error ? err.message : "无法读取活动监视器数据。");
      } finally {
        if (seq === reqSeqRef.current) {
          pendingUsage.current.clear();
          setLoading(false);
          if (abortRef.current === controller) abortRef.current = null;
        }
      }
    },
    [client.online, projectId, conversationId],
  );

  // Demand-driven subscription: subscribe before closing the gap, close immediately on hide/unmount.
  useEffect(() => {
    if (!active || !client.online) {
      setStreamConnected(false);
      abortRef.current?.abort();
      if (lifecycleTimerRef.current) {
        clearTimeout(lifecycleTimerRef.current);
        lifecycleTimerRef.current = null;
      }
      return;
    }

    subscribed.current = true;
    let initialFetched = false;
    let reconnecting = false;
    const connected = () => {
      setStreamConnected(true);
      // Opening the transport and receiving its connected event are one handshake.
      if (!initialFetched || reconnecting) {
        initialFetched = true;
        reconnecting = false;
        void fetchCockpit();
      }
    };
    const dispose = subscribeMonitorEvents(
      { kind: "monitor", projectId },
      (event) => {
        const ts = Date.now();
        setNowMs(ts);
        if (event.type === "connected") return connected();
        const applied = applyLiveMonitorEvent(telemetry.current, event, ts);
        telemetry.current = applied.threads;
        setLiveThreads(applied.threads);
        if (applied.usageAttempt) {
          const { contextId } = event;
          const attempt = applied.usageAttempt;
          // Close the subscribe/read gap even if the first snapshot is still in flight.
          if (!initialFetched || abortRef.current) {
            const pending = pendingUsage.current;
            pending.set(attempt.eventId, { contextId, attempt });
            if (pending.size > MONITOR_WINDOW) {
              const oldest = [...pending.values()].reduce((a, b) =>
                a.attempt.sequence < b.attempt.sequence ? a : b,
              );
              pending.delete(oldest.attempt.eventId);
            }
          }
          setCockpit((head) =>
            head?.contextId === contextId ? mergeLiveUsage(head, attempt) : head,
          );
        }
        if (applied.scopeBucketsDelta) {
          const d = applied.scopeBucketsDelta;
          setBuckets((prevBuckets) => {
            const next = new Map(prevBuckets);
            const existing = next.get(d.sec) ?? { output: 0, reasoning: 0, tool: 0 };
            next.set(d.sec, {
              output: existing.output + d.output,
              reasoning: existing.reasoning + d.reasoning,
              tool: existing.tool + d.tool,
            });
            const cutoff = d.sec - 90;
            for (const k of next.keys()) {
              if (k < cutoff) next.delete(k);
            }
            return next;
          });
        }
        if (applied.needsCockpitRefresh) {
          if (!lifecycleTimerRef.current) {
            lifecycleTimerRef.current = setTimeout(() => {
              lifecycleTimerRef.current = null;
              void fetchCockpit({ silent: true });
            }, 350);
          }
        }
      },
      {
        onOpen: connected,
        onError: () => {
          reconnecting = true;
          setStreamConnected(false);
        },
      },
    );

    // Fallback gap close if SSE/IPC already open or delayed.
    const fallback = setTimeout(() => {
      if (!initialFetched) {
        initialFetched = true;
        void fetchCockpit();
      }
    }, 120);

    return () => {
      subscribed.current = false;
      pendingUsage.current.clear();
      clearTimeout(fallback);
      if (lifecycleTimerRef.current) {
        clearTimeout(lifecycleTimerRef.current);
        lifecycleTimerRef.current = null;
      }
      abortRef.current?.abort();
      dispose();
      setStreamConnected(false);
    };
  }, [active, client.online, projectId, fetchCockpit]);

  const hasActiveLiveThreads = useMemo(
    () => [...liveThreads.values()].some((t) => t.active && nowMs - t.lastEventMs < 60_000),
    [liveThreads, nowMs],
  );
  const series = useMemo(
    () =>
      buildOscilloscopeSeries(
        buckets,
        cockpit?.tokens.attempts ?? [],
        nowMs,
        cockpit?.tokens.recentTurns ?? [],
      ),
    [buckets, cockpit?.tokens.attempts, cockpit?.tokens.recentTurns, nowMs],
  );
  const scopeStillWarm = hasActiveLiveThreads || series.some((s) => s.totalTps > 0);

  // Pure in-memory presentation clock (zero network/DB I/O) only while live streams or recent pulses are active.
  useEffect(() => {
    if (!active || !scopeStillWarm) return;
    const id = setTimeout(() => {
      setNowMs(Date.now());
    }, 500);
    return () => clearTimeout(id);
  }, [active, scopeStillWarm, nowMs]);

  const liveTotalTps = useMemo(() => {
    let sum = 0;
    for (const t of liveThreads.values()) {
      if (t.active) sum += computeLiveRate(t.samples, nowMs);
    }
    return Math.round(sum * 10) / 10;
  }, [liveThreads, nowMs]);

  const seriesPeak = useMemo(
    () => series.reduce((m, s) => Math.max(m, s.totalTps), 0),
    [series],
  );

  const allRows = useMemo(
    () => buildUnifiedProcessRows(cockpit, liveThreads, nowMs),
    [cockpit, liveThreads, nowMs],
  );
  const runningRows = allRows.filter(isRunningProcess);
  const term = query.trim().toLocaleLowerCase();
  const rows = (activeOnly ? runningRows : allRows).filter((row) =>
    !term || [row.title, row.subtitle, row.phaseLabel, row.model, row.id]
      .some((field) => field?.toLocaleLowerCase().includes(term)),
  );

  const handleControl = async (
    action: MonitorControlAction,
    targetId: string,
    expectedRevision?: number,
  ) => {
    if (busyControl) return;
    setBusyControl(`${action}:${targetId}`);
    setError("");
    try {
      await applicationCall("monitor.control", {
        action,
        targetId,
        ...(expectedRevision ? { expectedRevision } : {}),
        projectId,
      });
      const labels: Record<MonitorControlAction, string> = {
        "objective-pause": "已暂停目标执行。",
        "objective-resume": "已恢复目标执行。",
        "job-cancel": "已请求停止作业。",
        "delegation-cancel": "已请求取消子智能体。",
        "schedule-cancel": "已清除该计划。",
      };
      onNotice?.(labels[action] ?? "操作已提交。");
      await fetchCockpit({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "控制操作失败，请刷新后重试。");
    } finally {
      setBusyControl(null);
    }
  };

  const hardLimit = cockpit?.context.budget.effectiveHardLimit ?? 0;
  const estTokens = cockpit?.context.pressure.estimatedTokens ?? 0;
  const memRatio = hardLimit > 0 ? estTokens / hardLimit : 0;
  const memLevel = (cockpit?.context.pressure.level ?? "normal").toLowerCase();
  const memTone: "ok" | "warn" | "critical" =
    memLevel.includes("crit") || memLevel.includes("high") || memRatio >= 0.88
      ? "critical"
      : memLevel.includes("soft") || memLevel.includes("warn") || memRatio >= 0.72
        ? "warn"
        : "ok";

  const activeModels = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const r of allRows) {
      if (!r.live || !r.model) continue;
      if (seen.has(r.model)) continue;
      seen.add(r.model);
      out.push(r.model);
    }
    return out;
  }, [allRows]);
  const headerModelLabel =
    activeModels.length > 0
      ? activeModels.length === 1
        ? activeModels[0]!
        : `${activeModels[0]} +${activeModels.length - 1}`
      : (cockpit?.processes.model ??
          cockpit?.context.budget.model ??
          client.boot?.runtime.model ??
          null);
  const headerModelTitle =
    activeModels.length > 0
      ? `当前执行模型：${activeModels.join("、")}`
      : headerModelLabel
        ? `当前会话模型：${headerModelLabel}`
        : undefined;
  const displayTps =
    liveTotalTps > 0
      ? liveTotalTps
      : (cockpit?.tokens.throughput.latestTokensPerSec ??
        cockpit?.tokens.throughput.avgTokensPerSec ??
        0);

  if (!cockpit && !error && client.online) {
    return (
      <section className="monitor-app monitor-cockpit" aria-label="活动监视器">
        <div className="monitor-unavailable" role="status">
          <Activity size={28} aria-hidden="true" />
          <p>正在同步运行状态…</p>
        </div>
      </section>
    );
  }

  if (!cockpit && (error || !client.online)) {
    return (
      <section className="monitor-app monitor-cockpit" aria-label="活动监视器">
        <div className="monitor-unavailable">
          <Activity size={28} aria-hidden="true" />
          <h2>暂时无法获取运行状态</h2>
          <p role="alert">{error || "工作空间已离线，连接恢复后会自动更新。"}</p>
          {client.online && (
            <Button variant="secondary" size="sm" onClick={() => void fetchCockpit()}>
              <RefreshCw size={14} aria-hidden="true" />重新加载
            </Button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="monitor-app monitor-cockpit" aria-label="活动监视器">
      <header className="monitor-topbar">
        <div className="monitor-topbar-left">
          <span
            className={`monitor-pulse-dot ${streamConnected ? (hasActiveLiveThreads ? "is-busy" : "is-live") : "is-offline"}`}
            aria-hidden="true"
          />
          <Activity size={17} className="monitor-title-icon" aria-hidden="true" />
          <h2>活动监视器</h2>
          <span className="monitor-conn-badge" data-connected={streamConnected && client.online}>
            {!client.online ? "已离线" : !streamConnected ? (cockpit ? "上次同步" : "连接中") :
              hasActiveLiveThreads ? "并发执行中" : "实时监测中"}
          </span>
          {headerModelLabel && (
            <span className="monitor-model-chip" title={headerModelTitle}>
              <Cpu size={12} aria-hidden="true" />
              {headerModelLabel}
            </span>
          )}
        </div>
        <div className="monitor-topbar-right">
          <div className="monitor-filter-group" role="group" aria-label="进程过滤">
            <Button
              size="xs"
              type="button"
              className={cn(
                "monitor-filter-btn",
                !activeOnly &&
                  "[background:var(--studio-control-glass)] text-ink [box-shadow:var(--studio-elevation-small),var(--studio-glass-specular-edge)] is-active",
              )}
              aria-pressed={!activeOnly}
              onClick={() => setActiveOnly(false)}
            >
              全部 ({allRows.length})
            </Button>
            <Button
              size="xs"
              type="button"
              className={cn(
                "monitor-filter-btn",
                activeOnly &&
                  "[background:var(--studio-control-glass)] text-ink [box-shadow:var(--studio-elevation-small),var(--studio-glass-specular-edge)] is-active",
              )}
              aria-pressed={activeOnly}
              onClick={() => setActiveOnly(true)}
            >
              仅运行中 ({runningRows.length})
            </Button>
          </div>
          <Button
            variant="secondary"
            size="sm"
            className="monitor-refresh-btn"
            disabled={loading || !client.online}
            onClick={() => void fetchCockpit()}
          >
            <RefreshCw size={13} className={loading ? "spin" : undefined} aria-hidden="true" />
            <span>{loading ? "同步中…" : "刷新"}</span>
          </Button>
        </div>
      </header>

      {error && (
        <div className="monitor-banner is-error" role="alert">
          {error}
        </div>
      )}
      {cockpit && cockpit.processes.invariantViolations.length > 0 && (
        <div className="monitor-banner is-warn" role="status">
          内核不变量告警：{cockpit.processes.invariantViolations.slice(0, 3).join("；")}
          {cockpit.processes.invariantViolations.length > 3
            ? ` 等共 ${cockpit.processes.invariantViolations.length} 项`
            : ""}
        </div>
      )}

      {/* Telemetry Deck: Oscilloscope (Left) + Memory & Concurrency Instruments (Right) */}
      <div className="monitor-telemetry-deck">
        <section className="monitor-scope-card" aria-label="实时 Token 吞吐示波器">
          <div className="monitor-scope-head">
            <div className="monitor-scope-readout">
              <span className="monitor-kpi-label">
                {liveTotalTps > 0 ? "实时总输出速率" : "最近输出速率"}
              </span>
              <div className={`monitor-big-rate ${liveTotalTps > 0 ? "is-hot" : ""}`}>
                <strong>{displayTps.toFixed(1)}</strong>
                <span>tok/s</span>
              </div>
            </div>
            <div className="monitor-scope-metrics">
              <div className="monitor-mini-metric">
                <span>60s 峰值</span>
                <strong>{Math.max(seriesPeak, liveTotalTps).toFixed(1)}/s</strong>
              </div>
              <CacheMetric totals={cockpit?.tokens.totals} />
              <div className="monitor-mini-metric">
                <span>窗口总量</span>
                <strong>{formatCompact(cockpit?.tokens.totals.totalTokens)}</strong>
              </div>
            </div>
          </div>

          <OscilloscopeChart
            series={series}
            peakTps={Math.max(seriesPeak, liveTotalTps)}
            hasActive={hasActiveLiveThreads}
          />

          <div className="monitor-scope-foot">
            <div className="monitor-scope-legend">
              <span className="is-out">输出</span>
              <span className="is-reas">推理</span>
              {cockpit?.tokens.byModel.slice(0, 3).map((m) => (
                <span key={m.model} className="monitor-model-pill">
                  {m.model} · {formatCompact(m.totalTokens)}
                </span>
              ))}
            </div>
            <Button size="xs"
              type="button"
              className="monitor-link-toggle"
              aria-expanded={historyOpen}
              onClick={() => setHistoryOpen((v) => !v)}
            >
              {historyOpen ? "收起历史明细" : "历史明细"}
            </Button>
          </div>
        </section>

        <div className="monitor-instruments">
          <section className="monitor-ring-card" aria-label="上下文内存">
            <ContextRing
              ratio={memRatio}
              tone={memTone}
              label={hardLimit > 0 ? `${Math.round(memRatio * 100)}%` : "—"}
            />
            <div className="monitor-ring-info">
              <div className="monitor-ring-title-row">
                <HardDrive size={13} aria-hidden="true" />
                <span>上下文内存</span>
                <span className="monitor-ring-ver">
                  v{formatNumber(cockpit?.context.contextVersion)}
                </span>
              </div>
              <div className="monitor-ring-usage">
                <strong>{formatCompact(estTokens)}</strong>
                <span> / {formatCompact(hardLimit)} tok</span>
              </div>
              <div className="monitor-ring-meta">
                <span>认知帧 {formatNumber(cockpit?.context.pressure.activeFrames)}</span>
                <span>观测 {formatNumber(cockpit?.context.pressure.activeObservations)}</span>
                <Button size="xs"
                  type="button"
                  className="monitor-link-toggle"
                  aria-expanded={sessionsOpen}
                  onClick={() => setSessionsOpen((v) => !v)}
                >
                  记忆中 {cockpit?.context.sessions.length ?? 0} 会话
                </Button>
              </div>
            </div>
          </section>

          <section className="monitor-slots-card" aria-label="内核并发槽位">
            <div className="monitor-slot-row">
              <div className="monitor-slot-meta">
                <span>准入并发</span>
                <strong>
                  {cockpit?.processes.admission.inFlightCount ?? 0} /{" "}
                  {cockpit?.processes.admission.totalSlots ?? 8}
                  {(cockpit?.processes.admission.queuedCount ?? 0) > 0
                    ? ` (+${cockpit!.processes.admission.queuedCount} 排队)`
                    : ""}
                </strong>
              </div>
              <LedSlots
                used={cockpit?.processes.admission.inFlightCount ?? 0}
                total={cockpit?.processes.admission.totalSlots ?? 8}
              />
            </div>
            <div className="monitor-slot-row">
              <div className="monitor-slot-meta">
                <span>模型通道</span>
                <strong>
                  {cockpit?.processes.modelProvider.inFlight ?? 0} /{" "}
                  {cockpit?.processes.modelProvider.maxInFlight ?? 4}
                </strong>
              </div>
              <LedSlots
                used={cockpit?.processes.modelProvider.inFlight ?? 0}
                total={cockpit?.processes.modelProvider.maxInFlight ?? 4}
              />
            </div>
            <div className="monitor-slot-footer">
              <div className="monitor-slot-stat">
                <span>定时</span>
                <strong>{formatNumber(cockpit?.processes.summary.activeSchedules)}</strong>
              </div>
              <div className="monitor-slot-stat">
                <span>待审批</span>
                <strong>{formatNumber(cockpit?.processes.summary.pendingApprovals)}</strong>
              </div>
              <div className="monitor-slot-stat">
                <span>并发冲突</span>
                <strong>{formatNumber(cockpit?.processes.contextCapacity.contextTxConflictsTotal)}</strong>
              </div>
              <div className="monitor-slot-stat">
                <span>累计事件</span>
                <strong>{formatCompact(cockpit?.processes.eventWriter.committedEvents)}</strong>
              </div>
            </div>
          </section>
        </div>
      </div>

      {/* Collapsible Mounted Sessions Drawer */}
      {sessionsOpen && cockpit && (() => {
        const ws = cockpit.context.workingSet;
        const hasScopeVariance = cockpit.context.sessions.some(
          (s) => s.projection !== "full" || s.contextSharing === "isolated",
        );
        return (
          <section className="monitor-drawer" aria-label="已挂载会话目录">
            <div className="monitor-ws-stats">
              <div
                className="monitor-ws-stat"
                title="当前对话时，AI 可直接参考这些会话的聊天内容"
              >
                <span>记忆中会话</span>
                <strong>{formatNumber(cockpit.context.sessions.length)}</strong>
              </div>
              {ws.metadataOnlySessionCount > 0 && (
                <div
                  className="monitor-ws-stat"
                  title="上下文空间有限，仅保留这些会话的标题与概要"
                >
                  <span>仅摘要</span>
                  <strong>{formatNumber(ws.metadataOnlySessionCount)}</strong>
                </div>
              )}
              {ws.excluded.outsideWindow > 0 && (
                <div
                  className="monitor-ws-stat"
                  title="超过活跃时间窗口的历史会话，暂不占用上下文空间"
                >
                  <span>早期未载入</span>
                  <strong>{formatNumber(ws.excluded.outsideWindow)}</strong>
                </div>
              )}
              {ws.excluded.isolated > 0 && (
                <div
                  className="monitor-ws-stat"
                  title="已设置为不共享上下文的独立会话"
                >
                  <span>独立隔离</span>
                  <strong>{formatNumber(ws.excluded.isolated)}</strong>
                </div>
              )}
              {ws.excluded.archived > 0 && (
                <div
                  className="monitor-ws-stat"
                  title="已归档或已移除的旧会话"
                >
                  <span>已归档</span>
                  <strong>{formatNumber(ws.excluded.archived)}</strong>
                </div>
              )}
            </div>
            <div className="monitor-table-region monitor-sessions-region" role="region" tabIndex={0}>
              <table className="monitor-table monitor-sessions-table">
                <thead>
                  <tr>
                    <th>会话</th>
                    {hasScopeVariance && <th>记忆范围</th>}
                    <th className="monitor-num">最近活跃</th>
                  </tr>
                </thead>
                <tbody>
                  {cockpit.context.sessions.map((s) => {
                    const isCurrent = s.id === cockpit.context.activeSessionId;
                    const memoryScope =
                      (s.projection === "full" ? "对话内容" : "仅标题摘要") +
                      (s.contextSharing === "isolated" ? " · 已隔离" : "");
                    return (
                      <tr key={s.id} title={s.id}>
                        <td className="monitor-cell-primary">
                          <span className="monitor-sess-title-cell">
                            {isCurrent && <span className="monitor-sess-dot" aria-hidden="true" />}
                            <span>{s.title}</span>
                            {isCurrent && <span className="monitor-sess-current">当前</span>}
                          </span>
                        </td>
                        {hasScopeVariance && <td className="monitor-muted">{memoryScope}</td>}
                        <td className="monitor-num">{formatRowTime(s.lastActivityAt)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })()}

      {historyOpen && cockpit && (
        <MonitorHistory
          key={cockpit.contextId}
          head={cockpit.tokens}
          projectId={projectId}
          online={client.online && active}
        />
      )}

      {/* Single Unified Process / Thread Table */}
      <section className="monitor-process-panel" aria-label="任务与线程列表">
        <div className="monitor-process-tools">
          <strong>任务与线程</strong>
          <span>{rows.length} 项</span>
          <CollectionSearch
            label="查找任务与线程"
            placeholder="名称、阶段或模型"
            clearLabel="清除线程搜索"
            value={query}
            onChange={setQuery}
          />
        </div>
        <div className="monitor-table-region monitor-process-region" role="region" tabIndex={0}>
          {rows.length === 0 ? (
            <div className="monitor-empty">
              {loading || !cockpit
                ? "正在同步运行状态…"
                : !client.online || !streamConnected
                  ? "上次同步时没有对应记录，实时连接恢复后会自动更新。"
                : term
                  ? "没有匹配的任务或线程"
                  : activeOnly
                  ? "当前没有正在运行的线程或目标。"
                  : "系统空闲中，发起对话或任务后这里会实时显示线程与速率。"}
            </div>
          ) : (
            <table className="monitor-table monitor-process-table">
              <thead>
                <tr>
                  <th>任务 / 线程</th>
                  <th>阶段</th>
                  <th className="monitor-num">速率</th>
                  <th className="monitor-num">Token</th>
                  <th className="monitor-num">耗时 / 时间</th>
                  <th className="is-actions">控制</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row: MonitorProcessRow) => {
                  const expanded = expandedRowId === row.id;
                  const ratePct = row.tokensPerSec
                    ? Math.min(100, (row.tokensPerSec / Math.max(40, seriesPeak, 80)) * 100)
                    : 0;
                  return (
                    <Fragment key={row.id}>
                      <tr
                        className={`monitor-proc-row is-tier-${row.tier} ${row.live ? "is-live" : ""} ${expanded ? "is-expanded" : ""}`}
                        onClick={() => setExpandedRowId((cur) => (cur === row.id ? null : row.id))}
                      >
                        <td className="monitor-proc-name">
                          <Button
                            className="monitor-process-toggle h-auto w-full justify-start whitespace-normal px-0 text-left"
                            aria-expanded={expanded}
                            title={row.title}
                          >
                            <span className="monitor-expand-caret" aria-hidden="true">
                              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            </span>
                            <span className="monitor-proc-titles">
                              <strong>{row.title}</strong>
                              <small>{row.subtitle}</small>
                            </span>
                          </Button>
                        </td>
                        <td>
                          <span className={`monitor-stage-pill is-${row.phaseTone}`}>
                            {row.live && <span className="monitor-stage-dot" aria-hidden="true" />}
                            {row.phaseLabel}
                          </span>
                        </td>
                        <td className="monitor-num monitor-rate-cell">
                          {row.tokensPerSec !== null ? (
                            <div className="monitor-rate-wrap">
                              <MiniSparkline values={row.sparkline} />
                              <span className={row.live ? "monitor-rate-val is-live" : "monitor-rate-val"}>
                                {row.estimated ? "~" : ""}
                                {row.tokensPerSec.toFixed(1)} tok/s
                              </span>
                              {row.live && (
                                <span className="monitor-rate-bar">
                                  <i style={{ width: `${ratePct}%` }} />
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="monitor-muted">—</span>
                          )}
                        </td>
                        <td className="monitor-num">
                          {row.totalTokens !== null || row.outputTokens !== null ? (
                            <span className="monitor-tok-cell">
                              {row.estimated ? "~" : ""}
                              {formatCompact(row.totalTokens ?? row.outputTokens)}
                              {row.inputTokens !== null && row.inputTokens > 0 && (
                                <small>
                                  缓存 <CacheRead input={row.inputTokens} cached={row.cachedTokens} format={formatCompact} />
                                </small>
                              )}
                            </span>
                          ) : (
                            <span className="monitor-muted">—</span>
                          )}
                        </td>
                        <td className="monitor-num">
                          {row.elapsedMs !== null ? formatElapsed(row.elapsedMs) : formatRowTime(row.updatedAt)}
                        </td>
                        <td
                          className="is-actions"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {row.controlAction ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={!client.online || busyControl !== null}
                              onClick={() =>
                                void handleControl(
                                  row.controlAction!.action,
                                  row.controlAction!.targetId,
                                  row.controlAction!.expectedRevision,
                                )
                              }
                            >
                              {row.controlAction.action === "objective-pause" ? (
                                <Pause size={12} aria-hidden="true" />
                              ) : row.controlAction.action === "objective-resume" ? (
                                <Play size={12} aria-hidden="true" />
                              ) : (
                                <Square size={12} aria-hidden="true" />
                              )}
                              {row.controlAction.label}
                            </Button>
                          ) : (
                            <span className="monitor-muted">—</span>
                          )}
                        </td>
                      </tr>
                      {expanded && (
                        <tr className="monitor-proc-detail-row">
                          <td colSpan={6}>
                            {active && client.online && cockpit && row.threadId && (
                              <ThreadCacheDetails
                                key={[projectId, cockpit.contextId, row.threadId].join("/")}
                                projectId={projectId}
                                contextId={cockpit.contextId}
                                threadId={row.threadId}
                                snapshotAt={cockpit.generatedAt}
                                latest={cockpit.tokens.attempts.find(
                                  (a) => a.threadId === row.threadId,
                                )?.sequence}
                              />
                            )}
                            <div className="monitor-proc-detail">
                              <span>标识：{row.id}</span>
                              {row.detailNote && <span className="monitor-detail-note">说明：{row.detailNote}</span>}
                              {row.model && <span>模型：{row.model}</span>}
                              {row.inputTokens !== null && <span>输入：{formatNumber(row.inputTokens)}</span>}
                              {row.inputTokens !== null && row.inputTokens > 0 && (
                                <span>缓存命中 <CacheRead input={row.inputTokens} cached={row.cachedTokens} format={formatNumber} /></span>
                              )}
                              {row.outputTokens !== null && <span>输出：{formatNumber(row.outputTokens)}</span>}
                              {row.reasoningTokens !== null && row.reasoningTokens > 0 && (
                                <span>推理：{formatNumber(row.reasoningTokens)}</span>
                              )}
                              {row.requestMs !== null && <span>首包：{formatElapsed(row.requestMs)}</span>}
                              {row.streamMs !== null && <span>流式：{formatElapsed(row.streamMs)}</span>}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </section>
  );
}
