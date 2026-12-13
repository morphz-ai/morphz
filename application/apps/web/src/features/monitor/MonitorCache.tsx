import { useEffect, useMemo, useState } from "react";
import {
  monitorCacheRatio,
  type MonitorCacheTotals,
  type MonitorThreadCacheSnapshot,
} from "../../../../../packages/core/src/monitor.js";
import { applicationCall } from "../../application-transport.js";
import { Tooltip } from "../../ui/Tooltip.js";

const count = new Intl.NumberFormat("en-US");

function percent(value: number | null) {
  if (value === null) return "—";
  if (value === 0 || value === 1) return value === 0 ? "0%" : "100%";
  const rounded = (100 * value).toFixed(1);
  if (rounded === "0.0") return "<0.1%";
  if (rounded === "100.0") return ">99.9%";
  return rounded + "%";
}

// One call always uses its own input. Output and cache writes are not hits.
export function CacheRead({
  input,
  cached,
  format,
}: {
  input: number;
  cached: number | null;
  format: (tokens: number) => string;
}) {
  const ratio = monitorCacheRatio(cached, input);
  if (ratio === null || cached === null)
    return (
      <span className="monitor-muted" aria-label="未报告缓存用量">
        —
      </span>
    );
  return (
    <span className="monitor-cache-read">
      {format(cached)} <span>{percent(ratio)}</span>
    </span>
  );
}

function CacheBreakdown({ totals }: { totals: MonitorCacheTotals }) {
  const c = totals;
  const unknown = c.attempts - c.reportedAttempts;
  return (
    <span className="monitor-cache-breakdown">
      <span>
        <span>最近 {c.attempts} 次请求</span>
        <b>复用率 {percent(c.cacheReuseRatio)}</b>
      </span>
      <span>
        <span>命中量 / 命中请求的输入</span>
        <b>
          {c.hitAttempts
            ? count.format(c.cachedInputTokens) +
              " / " +
              count.format(c.hitInputTokens)
            : "—"}
        </b>
      </span>
      <span>
        <span>命中请求</span>
        <b>
          {c.reportedAttempts
            ? c.hitAttempts +
              " / " +
              c.reportedAttempts +
              " 次 · " +
              percent(c.hitAttempts / c.reportedAttempts)
            : "—"}
        </b>
      </span>
      <span>
        <span>零命中</span>
        <b>{c.reportedAttempts - c.hitAttempts} 次</b>
      </span>
      {unknown > 0 && (
        <span>
          <span>缺少统计</span>
          <b>{unknown} 次</b>
        </span>
      )}
      <span className="monitor-cache-overall">
        <span>全部输入</span>
        <b>{count.format(c.inputTokens)}</b>
      </span>
      {unknown > 0 && (
        <span>
          <span>有缓存统计的输入</span>
          <b>{count.format(c.reportedInputTokens)}</b>
        </span>
      )}
      <span>
        <span>整体命中率</span>
        <b>{percent(c.cacheHitRatio)}</b>
      </span>
    </span>
  );
}

export function CacheMetric({ totals }: { totals?: MonitorCacheTotals }) {
  const detail = useMemo(
    () =>
      totals && totals.attempts > 0 ? (
        <CacheBreakdown totals={totals} />
      ) : (
        "暂无请求记录"
      ),
    [totals],
  );
  return (
    <Tooltip label={detail} className="monitor-cache-tooltip">
      <div
        className="monitor-mini-metric monitor-cache-metric"
        role="group"
        tabIndex={0}
      >
        <span>缓存复用率</span>
        <strong>{percent(totals?.cacheReuseRatio ?? null)}</strong>
      </div>
    </Tooltip>
  );
}

// An expanded row owns a single aggregate. A fresh snapshot closes reconnect
// gaps. Other threads' stream deltas and the chart timer never trigger reads.
export function ThreadCacheDetails({
  projectId,
  contextId,
  threadId,
  snapshotAt,
  latest,
}: {
  projectId: string;
  contextId: string;
  threadId: string;
  snapshotAt: string;
  latest?: number;
}) {
  const [totals, setTotals] = useState<MonitorCacheTotals | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void applicationCall(
      "monitor.read",
      { tab: "thread-cache", projectId, threadId },
      { signal },
    )
      .then((result) => {
        if (signal.aborted) return;
        const data = result as MonitorThreadCacheSnapshot;
        if (
          data.tab !== "thread-cache" ||
          data.contextId !== contextId ||
          data.threadId !== threadId
        ) {
          setUnavailable(true);
          return;
        }
        setTotals(data.totals);
        setUnavailable(false);
      })
      .catch(() => {
        if (!signal.aborted) setUnavailable(true);
      });
    return () => controller.abort();
  }, [projectId, contextId, threadId, snapshotAt, latest]);

  if (unavailable)
    return <div className="monitor-muted">暂时无法读取线程统计</div>;
  if (!totals) return <div className="monitor-muted">正在读取线程统计…</div>;
  if (!totals.attempts)
    return <div className="monitor-muted">当前线程暂无用量记录</div>;
  const unknown = totals.attempts - totals.reportedAttempts;
  return (
    <div className="monitor-thread-cache" aria-label="线程缓存统计">
      <strong>本线程累计 · {totals.attempts} 次请求</strong>
      <span>
        缓存复用率 <b>{percent(totals.cacheReuseRatio)}</b>
      </span>
      {totals.hitAttempts > 0 && (
        <span>
          命中量 / 命中请求的输入{" "}
          <b>
            {count.format(totals.cachedInputTokens)} /{" "}
            {count.format(totals.hitInputTokens)}
          </b>
        </span>
      )}
      <span>命中 {totals.hitAttempts} 次</span>
      <span>零命中 {totals.reportedAttempts - totals.hitAttempts} 次</span>
      {unknown > 0 && <span>缺少统计 {unknown} 次</span>}
      <span>
        全部输入 <b>{count.format(totals.inputTokens)}</b>
      </span>
      <span>
        整体命中率 <b>{percent(totals.cacheHitRatio)}</b>
      </span>
    </div>
  );
}
