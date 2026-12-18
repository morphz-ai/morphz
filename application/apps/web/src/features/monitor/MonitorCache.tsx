import { useEffect, useMemo, useState } from "react";
import { Info } from "lucide-react";
import { Button } from "../../components/ui/index.js";
import {
  monitorCacheRatio,
  type MonitorCacheTotals,
  type MonitorThreadCacheSnapshot,
} from "../../../../../packages/core/src/monitor.js";
import { applicationCall } from "../../application-transport.js";
import { Tooltip } from "../../ui/Tooltip.js";

const count = new Intl.NumberFormat("en-US");

export function percent(value: number | null) {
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

// Only requests with valid cache counters contribute to the input total.
// A reported zero is a measurement, including when every request missed.
function CacheDetails({
  totals: c,
  inTooltip = false,
}: {
  totals: MonitorCacheTotals;
  inTooltip?: boolean;
}) {
  const unknown = c.attempts - c.reportedAttempts;
  const misses = c.reportedAttempts - c.hitAttempts;
  return (
    <>
      {c.reportedAttempts > 0 && (
        <>
          <span>
            <span>命中量 / {unknown ? "已统计输入" : "输入量"}</span>{" "}
            <b>
              {count.format(c.cachedInputTokens)} /{" "}
              {count.format(c.reportedInputTokens)}
            </b>
          </span>
          <span>
            <span>命中请求</span>{" "}
            <b>
              {c.hitAttempts} / {c.reportedAttempts} 次
            </b>
          </span>
          <span>
            <span>零命中</span> <b>{misses} 次</b>
          </span>
        </>
      )}
      {unknown > 0 && (
        <>
          <span>
            <span>缺少统计，未计入</span> <b>{unknown} 次</b>
          </span>
          <span>
            <span>全部输入</span> <b>{count.format(c.inputTokens)}</b>
          </span>
        </>
      )}
      {c.hitAttempts > 0 && misses > 0 && (
        <span className={inTooltip ? "monitor-cache-overall" : undefined}>
          <span>复用率（仅命中请求）</span> <b>{percent(c.cacheReuseRatio)}</b>
        </span>
      )}
    </>
  );
}

const cacheExplanation = (
  <span className="monitor-cache-explanation">
    <span>Morphz 的上下文管理以降低长期运行的综合成本为目标，而非最大化缓存命中率。</span>
    <span>智能体会根据需要主动调整上下文结构，减少后续推理的输入量。因此，即使缓存命中率有所下降，完成同一任务的综合成本仍可能更低。</span>
  </span>
);

export function CacheHint() {
  return (
    <Tooltip label={cacheExplanation} className="monitor-cache-tooltip" preferLeftOf=".monitor-mini">
      <Button variant="ghost" size="xs" className="monitor-cache-hint" aria-label="缓存命中率说明">
        <Info size={14} aria-hidden="true" />
      </Button>
    </Tooltip>
  );
}

export function CacheMetric({ totals }: { totals?: MonitorCacheTotals }) {
  const detail = useMemo(
    () => (
      <>
        {cacheExplanation}
        <span className="monitor-cache-detail">
          {totals && totals.attempts > 0 ? (
            <span className="monitor-cache-breakdown">
              <span>
                <span>最近 {totals.attempts} 次请求</span>
                <b>命中率 {percent(totals.cacheHitRatio)}</b>
              </span>
              <CacheDetails totals={totals} inTooltip />
            </span>
          ) : "暂无请求记录"}
        </span>
      </>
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
        <span className="monitor-cache-label">缓存命中率<Info size={13} aria-hidden="true" /></span>
        <strong>{percent(totals?.cacheHitRatio ?? null)}</strong>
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
  return (
    <div className="monitor-thread-cache" aria-label="线程缓存统计">
      <strong>本线程累计 · {totals.attempts} 次请求</strong>
      <span>
        缓存命中率 <b>{percent(totals.cacheHitRatio)}</b>
      </span>
      <CacheDetails totals={totals} />
    </div>
  );
}
