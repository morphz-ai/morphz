import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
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
import {
  contextCapacityPresentation,
  formatContextCapacity,
} from "../../../../../packages/core/src/context-usage.js";
import type {
  MonitorContextSnapshot,
  MonitorControlAction,
  MonitorTokenAttempt,
  MonitorTokensSnapshot,
} from "../../../../../packages/core/src/monitor.js";
import type { WorkspaceClient } from "../../client.js";
import { applicationCall } from "../../application-transport.js";
import { t, useLocale } from "../../i18n/index.js";
import { useMonitorProjectId, useMonitorSource, useTelemetry } from "./MonitorSource.js";
import { PinMetric } from './MonitorLayout.js';
import { Button } from "../../components/ui/index.js";
import { cn } from "../../lib/utils.js";
import { CollectionSearch } from "../../CollectionSearch.js";
import {
  buildUnifiedProcessRows,
  isRunningProcess,
  type MonitorProcessRow,
  type OscilloscopeBucket,
} from "./monitor-live-state.js";

import { CacheMetric, CacheRead, ThreadCacheDetails } from "./MonitorCache.js";

function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

export function formatCompact(value: number | null | undefined): string {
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
  useLocale();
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
      if (older.contextId !== head.contextId) throw new Error(t("monitor.historyContextChanged"));
      setHistory({
        attempts: mergeTokenAttempts(page.attempts, older.attempts),
        nextBeforeSequence: older.nextBeforeSequence,
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : t("monitor.historyLoadFailed"));
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  }

  return (
    <section className="monitor-drawer" aria-label={t("monitor.historyAria")}>
      <div ref={region} className="monitor-table-region" role="region" tabIndex={0}>
        <table className="monitor-table monitor-history-table">
          <thead>
            <tr>
              <th>{t("monitor.time")}</th>
              <th>{t("monitor.model")}</th>
              <th className="monitor-num">{t("monitor.input")}</th>
              <th className="monitor-num">{t("monitor.historyCached")}</th>
              <th className="monitor-num">{t("monitor.output")}</th>
              <th className="monitor-num">{t("monitor.reasoning")}</th>
              <th className="monitor-num">{t("monitor.total")}</th>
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
      {!page.attempts.length && <span className="monitor-muted">{t("monitor.historyEmpty")}</span>}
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
              {loading ? t("monitor.loading") : t("monitor.loadOlder")}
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
              {t("monitor.backToLatest")}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

export function OscilloscopeChart({
  compact = false,
  series,
  peakTps,
  hasActive,
}: {
  compact?: boolean;
  series: readonly OscilloscopeBucket[];
  peakTps: number;
  hasActive: boolean;
}) {
  useLocale();
  const uid = useId().replace(/:/g, "");
  const width = compact ? 270 : 620;
  const height = compact ? 76 : 148;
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
      aria-label={t("monitor.scopeAria")}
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
        {t("monitor.scopeNow")}
      </text>
    </svg>
  );
}

export function contextGauge(context?: MonitorContextSnapshot) {
  const used = context?.pressure.estimatedTokens ?? null;
  const capacity = contextCapacityPresentation(
    {
      inputTokens: context?.budget.effectiveHardLimit ?? null,
      windowTokens: context?.budget.windowTokens ?? null,
      outputTokens: context?.budget.outputTokens ?? null,
      physicalInputTokens: context?.budget.physicalInputTokens ?? null,
    },
    used,
  );
  const hardLimit =
    capacity.totalTokens ?? context?.budget.effectiveHardLimit ?? 0;
  const estTokens = used ?? 0;
  const memRatio = hardLimit > 0 && used !== null ? used / hardLimit : 0;
  const level = context?.pressure.level.toLowerCase() ?? "";
  const memTone =
    /crit|high/.test(level) || memRatio >= 0.88
      ? "critical"
      : /soft|warn/.test(level) || memRatio >= 0.72
        ? "warn"
        : "ok";
  const estimated = Boolean(
    used !== null &&
      context?.pressure.tokenAccuracy &&
      context.pressure.tokenAccuracy !== "exact",
  );
  return { hardLimit, estTokens, memRatio, memTone, estimated } as const;
}

export function ContextRing({
  ratio,
  tone,
  label,
}: {
  ratio: number;
  tone: "ok" | "warn" | "critical";
  label: string;
}) {
  useLocale();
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
      aria-valuenow={label === '—' ? undefined : Math.round(clamped * 100)}
      aria-label={t("monitor.ringAria")}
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
  if (total <= 0) return null;
  const segments = Math.min(12, total);
  // Preserve the idle and full signals even when one light represents several slots.
  const lit = used <= 0 ? 0 : used >= total ? segments
    : Math.max(1, Math.min(segments - 1, Math.round(used / total * segments)));
  return (
    <div className="monitor-led-row" aria-label={`${used}/${total}`}>
      {Array.from({ length: segments }).map((_, idx) => (
        <span
          key={idx}
          className={idx < lit ? "monitor-led is-on" : "monitor-led"}
        />
      ))}
    </div>
  );
}

type ActivityMonitorProps = {
  client: WorkspaceClient;
  projectId: string;
  conversationId?: string;
  active: boolean;
  onNotice?: (message: string) => void;
};

export function ActivityMonitor(props: ActivityMonitorProps) {
  // The host keeps open apps mounted across workspaces. Only the current
  // workspace owns this source; never attach a hidden foreign cockpit to it.
  const projectId = useMonitorProjectId();
  if (projectId !== props.projectId) return null;
  return <WorkspaceMonitor {...props} />;
}

function WorkspaceMonitor({ client, projectId, conversationId, active, onNotice }: ActivityMonitorProps) {
  const locale = useLocale();
  const { liveThreads, nowMs, series, seriesPeak, sampledPeak, hasActiveLiveThreads, liveTotalTps, displayTps } = useTelemetry(active && client.online);
  const [controlError, setError] = useState("");
  const [busyControl, setBusyControl] = useState<string | null>(null);
  const [activeOnly, setActiveOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null);

  const demand = useMemo(() => ({ conversationId }), [conversationId]);
  const { cockpit, connected: streamConnected, loading, error: readError, refresh } =
    useMonitorSource(projectId, active && client.online, demand);
  const error = readError || controlError;
  function fetchCockpit(opts?: { silent?: boolean }) {
    setError("");
    return refresh(opts);
  }

  const allRows = useMemo(
    () => buildUnifiedProcessRows(cockpit, liveThreads, nowMs),
    [cockpit, liveThreads, nowMs, locale],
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
        "objective-pause": t("monitor.controlObjectivePauseDone"),
        "objective-resume": t("monitor.controlObjectiveResumeDone"),
        "job-cancel": t("monitor.controlJobCancelDone"),
        "delegation-cancel": t("monitor.controlDelegationCancelDone"),
        "schedule-cancel": t("monitor.controlScheduleCancelDone"),
      };
      onNotice?.(labels[action] ?? t("monitor.controlSubmitted"));
      await fetchCockpit({ silent: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("monitor.controlFailed"));
    } finally {
      setBusyControl(null);
    }
  };

  const { hardLimit, estTokens, memRatio, memTone, estimated } = contextGauge(cockpit?.context);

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
      ? t("monitor.currentRunningModels", { models: activeModels.join(t("monitor.listSeparator")) })
      : headerModelLabel
        ? t("monitor.currentSessionModel", { model: headerModelLabel })
        : undefined;


  if (!cockpit && !error && client.online) {
    return (
      <section className="monitor-app monitor-cockpit" aria-label={t("monitor.appTitle")}>
        <div className="monitor-unavailable" role="status">
          <Activity size={28} aria-hidden="true" />
          <p>{t("monitor.syncing")}</p>
        </div>
      </section>
    );
  }

  if (!cockpit) {
    return (
      <section className="monitor-app monitor-cockpit" aria-label={t("monitor.appTitle")}>
        <div className="monitor-unavailable">
          <Activity size={28} aria-hidden="true" />
          <h2>{t("monitor.unavailableTitle")}</h2>
          <p role="alert">{error || t("monitor.workspaceOffline")}</p>
          {client.online && (
            <Button variant="secondary" size="sm" onClick={() => void fetchCockpit()}>
              <RefreshCw size={14} aria-hidden="true" />{t("monitor.reload")}
            </Button>
          )}
        </div>
      </section>
    );
  }

  const { admission, modelProvider } = cockpit.processes;
  return (
    <section className="monitor-app monitor-cockpit" aria-label={t("monitor.appTitle")}>
      <header className="monitor-topbar">
        <div className="monitor-topbar-left">
          <span
            className={`monitor-pulse-dot ${streamConnected ? (hasActiveLiveThreads ? "is-busy" : "is-live") : "is-offline"}`}
            aria-hidden="true"
          />
          <Activity size={17} className="monitor-title-icon" aria-hidden="true" />
          <h2>{t("monitor.appTitle")}</h2>
          <span className="monitor-conn-badge" data-connected={streamConnected && client.online}>
            {!client.online ? t("monitor.connOffline") : !streamConnected ? (cockpit ? t("monitor.connLastSync") : t("monitor.connConnecting")) :
              hasActiveLiveThreads ? t("monitor.connBusy") : t("monitor.connLive")}
          </span>
          {headerModelLabel && (
            <span className="monitor-model-chip" title={headerModelTitle}>
              <Cpu size={12} aria-hidden="true" />
              {headerModelLabel}
            </span>
          )}
        </div>
        <div className="monitor-topbar-right">
          <div className="monitor-filter-group" role="group" aria-label={t("monitor.filterGroupAria")}>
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
              {t("monitor.filterAll", { count: allRows.length })}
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
              {t("monitor.filterRunning", { count: runningRows.length })}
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
            <span>{loading ? t("monitor.refreshing") : t("monitor.refresh")}</span>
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
          {t("monitor.invariantAlert", {
            items: cockpit.processes.invariantViolations.slice(0, 3).join(t("monitor.invariantSeparator")),
          })}
          {cockpit.processes.invariantViolations.length > 3
            ? t("monitor.invariantAlertMore", { count: cockpit.processes.invariantViolations.length })
            : ""}
        </div>
      )}

      {/* Telemetry Deck: Oscilloscope (Left) + Memory & Concurrency Instruments (Right) */}
      <div className="monitor-telemetry-deck">
        <section className="monitor-scope-card" aria-label={t("monitor.scopeCardAria")}>
          <div className="monitor-scope-head">
            <div className="monitor-scope-readout">
              <span className="monitor-kpi-label">
                {liveTotalTps > 0 ? t("monitor.liveTotalRate") : t("monitor.recentRate")} <PinMetric id="rate"/>
              </span>
              <div className={`monitor-big-rate ${liveTotalTps > 0 ? "is-hot" : ""}`}>
                <strong>{displayTps?.toFixed(1) ?? '—'}</strong>
                <span>tok/s</span>
              </div>
            </div>
            <div className="monitor-scope-metrics">
              <div className="monitor-mini-metric">
                <span>{t("monitor.peak60s")}</span>
                <strong>{sampledPeak === null ? '—' : `${sampledPeak.toFixed(1)}/s`}</strong>
              </div>
              <div className="monitor-pin-metric"><CacheMetric totals={cockpit?.tokens.totals} /><PinMetric id="cache"/></div>
              <div className="monitor-mini-metric">
                <span>{t("monitor.windowTotal")} <PinMetric id="usage"/></span>
                <strong>{formatCompact(cockpit?.tokens.totals.totalTokens)}</strong>
              </div>
            </div>
          </div>

          <OscilloscopeChart
            series={series}
            peakTps={seriesPeak}
            hasActive={hasActiveLiveThreads}
          />

          <div className="monitor-scope-foot">
            <div className="monitor-scope-legend">
              <span className="is-out">{t("monitor.output")}</span>
              <span className="is-reas">{t("monitor.reasoning")}</span>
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
              {historyOpen ? t("monitor.collapseHistory") : t("monitor.showHistory")}
            </Button>
          </div>
        </section>

        <div className="monitor-instruments">
          <section className="monitor-ring-card" aria-label={t("monitor.contextMemoryAria")}>
            <ContextRing
              ratio={memRatio}
              tone={memTone}
              label={
                hardLimit > 0 && cockpit?.context.pressure.estimatedTokens != null
                  ? `${Math.round(memRatio * 100)}%`
                  : "—"
              }
            />
            <div className="monitor-ring-info">
              <div className="monitor-ring-title-row">
                <HardDrive size={13} aria-hidden="true" />
                <span>{t("monitor.contextMemory")}</span><PinMetric id="memory"/>
                <span className="monitor-ring-ver">
                  v{formatNumber(cockpit?.context.contextVersion)}
                </span>
              </div>
              <div className="monitor-ring-usage">
                <strong>
                  {cockpit?.context.pressure.estimatedTokens == null
                    ? "—"
                    : `${estimated ? "≈ " : ""}${formatContextCapacity(estTokens)}`}
                </strong>
                <span> / {hardLimit > 0 ? formatContextCapacity(hardLimit) : "—"} tok</span>
              </div>
              <div className="monitor-ring-meta">
                <span>{t("monitor.frames")} {formatNumber(cockpit?.context.pressure.activeFrames)}</span>
                <span>{t("monitor.observations")} {formatNumber(cockpit?.context.pressure.activeObservations)}</span>
                <Button size="xs"
                  type="button"
                  className="monitor-link-toggle"
                  aria-expanded={sessionsOpen}
                  onClick={() => setSessionsOpen((v) => !v)}
                >
                  {t("monitor.sessionsCount", { count: cockpit?.context.sessions.length ?? 0 })}
                </Button>
              </div>
            </div>
          </section>

          <section className="monitor-slots-card" aria-label={t("monitor.slotsAria")}>
            <div className="monitor-slot-row">
              <div className="monitor-slot-meta">
                <span>{t("monitor.admissionConcurrency")}</span>
                <strong>
                  {admission.inFlightCount} / {admission.totalSlots || "—"}
                  {admission.queuedCount > 0
                    ? t("monitor.queuedSuffix", { count: admission.queuedCount })
                    : ""}
                </strong>
              </div>
              <LedSlots used={admission.inFlightCount} total={admission.totalSlots} />
            </div>
            <div className="monitor-slot-row">
              <div className="monitor-slot-meta">
                <span>{t("monitor.modelChannel")}</span>
                <strong>
                  {modelProvider.inFlight} / {modelProvider.maxInFlight || "—"}
                </strong>
              </div>
              <LedSlots used={modelProvider.inFlight} total={modelProvider.maxInFlight} />
            </div>
            <div className="monitor-slot-footer">
              <div className="monitor-slot-stat">
                <span>{t("monitor.statScheduled")}</span>
                <strong>{formatNumber(cockpit?.processes.summary.activeSchedules)}</strong>
              </div>
              <div className="monitor-slot-stat">
                <span>{t("monitor.statPendingApprovals")}</span>
                <strong>{formatNumber(cockpit?.processes.summary.pendingApprovals)}</strong>
              </div>
              <div className="monitor-slot-stat">
                <span>{t("monitor.statConflicts")}</span>
                <strong>{formatNumber(cockpit?.processes.contextCapacity.contextTxConflictsTotal)}</strong>
              </div>
              <div className="monitor-slot-stat">
                <span>{t("monitor.statCommittedEvents")}</span>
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
          <section className="monitor-drawer" aria-label={t("monitor.sessionsDrawerAria")}>
            <div className="monitor-ws-stats">
              <div
                className="monitor-ws-stat"
                title={t("monitor.wsMemoryTitle")}
              >
                <span>{t("monitor.wsMemory")}</span>
                <strong>{formatNumber(cockpit.context.sessions.length)}</strong>
              </div>
              {ws.metadataOnlySessionCount > 0 && (
                <div
                  className="monitor-ws-stat"
                  title={t("monitor.wsMetadataTitle")}
                >
                  <span>{t("monitor.wsMetadata")}</span>
                  <strong>{formatNumber(ws.metadataOnlySessionCount)}</strong>
                </div>
              )}
              {ws.excluded.outsideWindow > 0 && (
                <div
                  className="monitor-ws-stat"
                  title={t("monitor.wsOutsideWindowTitle")}
                >
                  <span>{t("monitor.wsOutsideWindow")}</span>
                  <strong>{formatNumber(ws.excluded.outsideWindow)}</strong>
                </div>
              )}
              {ws.excluded.isolated > 0 && (
                <div
                  className="monitor-ws-stat"
                  title={t("monitor.wsIsolatedTitle")}
                >
                  <span>{t("monitor.wsIsolated")}</span>
                  <strong>{formatNumber(ws.excluded.isolated)}</strong>
                </div>
              )}
              {ws.excluded.archived > 0 && (
                <div
                  className="monitor-ws-stat"
                  title={t("monitor.wsArchivedTitle")}
                >
                  <span>{t("monitor.wsArchived")}</span>
                  <strong>{formatNumber(ws.excluded.archived)}</strong>
                </div>
              )}
            </div>
            <div className="monitor-table-region monitor-sessions-region" role="region" tabIndex={0}>
              <table className="monitor-table monitor-sessions-table">
                <thead>
                  <tr>
                    <th>{t("monitor.colSession")}</th>
                    {hasScopeVariance && <th>{t("monitor.colMemoryScope")}</th>}
                    <th className="monitor-num">{t("monitor.colLastActivity")}</th>
                  </tr>
                </thead>
                <tbody>
                  {cockpit.context.sessions.map((s) => {
                    const isCurrent = s.id === cockpit.context.activeSessionId;
                    const memoryScope =
                      (s.projection === "full" ? t("monitor.scopeFull") : t("monitor.scopeSummary")) +
                      (s.contextSharing === "isolated" ? t("monitor.scopeIsolatedSuffix") : "");
                    return (
                      <tr key={s.id} title={s.id}>
                        <td className="monitor-cell-primary">
                          <span className="monitor-sess-title-cell">
                            {isCurrent && <span className="monitor-sess-dot" aria-hidden="true" />}
                            <span>{s.title}</span>
                            {isCurrent && <span className="monitor-sess-current">{t("monitor.currentBadge")}</span>}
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
      <section className="monitor-process-panel" aria-label={t("monitor.processPanelAria")}>
        <div className="monitor-process-tools">
          <strong>{t("monitor.processPanelTitle")}</strong>
          <span>{t("monitor.processCount", { count: rows.length })}</span>
          <CollectionSearch
            label={t("monitor.searchLabel")}
            placeholder={t("monitor.searchPlaceholder")}
            clearLabel={t("monitor.searchClearLabel")}
            value={query}
            onChange={setQuery}
          />
        </div>
        <div className="monitor-table-region monitor-process-region" role="region" tabIndex={0}>
          {rows.length === 0 ? (
            <div className="monitor-empty">
              {loading || !cockpit
                ? t("monitor.syncing")
                : !client.online || !streamConnected
                  ? t("monitor.emptyDisconnected")
                : term
                  ? t("monitor.emptyNoMatch")
                  : activeOnly
                  ? t("monitor.emptyNoActive")
                  : t("monitor.emptyIdle")}
            </div>
          ) : (
            <table className="monitor-table monitor-process-table">
              <thead>
                <tr>
                  <th>{t("monitor.colTaskThread")}</th>
                  <th>{t("monitor.colPhase")}</th>
                  <th className="monitor-num">{t("monitor.colRate")}</th>
                  <th className="monitor-num">Token</th>
                  <th className="monitor-num">{t("monitor.colDurationTime")}</th>
                  <th className="is-actions">{t("monitor.colControl")}</th>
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
                                  {t("monitor.inlineCache")} <CacheRead input={row.inputTokens} cached={row.cachedTokens} format={formatCompact} />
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
                              <span>{t("monitor.detailId", { value: row.id })}</span>
                              {row.detailNote && <span className="monitor-detail-note">{t("monitor.detailNote", { value: row.detailNote })}</span>}
                              {row.model && <span>{t("monitor.detailModel", { value: row.model })}</span>}
                              {row.inputTokens !== null && <span>{t("monitor.detailInput", { value: formatNumber(row.inputTokens) })}</span>}
                              {row.inputTokens !== null && row.inputTokens > 0 && (
                                <span>{t("monitor.historyCached")} <CacheRead input={row.inputTokens} cached={row.cachedTokens} format={formatNumber} /></span>
                              )}
                              {row.outputTokens !== null && <span>{t("monitor.detailOutput", { value: formatNumber(row.outputTokens) })}</span>}
                              {row.reasoningTokens !== null && row.reasoningTokens > 0 && (
                                <span>{t("monitor.detailReasoning", { value: formatNumber(row.reasoningTokens) })}</span>
                              )}
                              {row.requestMs !== null && <span>{t("monitor.detailFirstByte", { value: formatElapsed(row.requestMs) })}</span>}
                              {row.streamMs !== null && <span>{t("monitor.detailStream", { value: formatElapsed(row.streamMs) })}</span>}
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
