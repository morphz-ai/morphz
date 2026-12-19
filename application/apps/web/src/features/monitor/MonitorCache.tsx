import { useEffect, useMemo, useState } from "react";
import { Info } from "lucide-react";
import { Button } from "../../components/ui/index.js";
import {
  monitorCacheRatio,
  type MonitorCacheTotals,
  type MonitorThreadCacheSnapshot,
} from "../../../../../packages/core/src/monitor.js";
import { applicationCall } from "../../application-transport.js";
import { t, useLocale } from "../../i18n/index.js";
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
  useLocale();
  const ratio = monitorCacheRatio(cached, input);
  if (ratio === null || cached === null)
    return (
      <span className="monitor-muted" aria-label={t("monitor.cacheUnreportedAria")}>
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
  useLocale();
  const unknown = c.attempts - c.reportedAttempts;
  const misses = c.reportedAttempts - c.hitAttempts;
  return (
    <>
      {c.reportedAttempts > 0 && (
        <>
          <span>
            <span>{unknown ? t("monitor.cacheRatioReportedLabel") : t("monitor.cacheRatioInputLabel")}</span>{" "}
            <b>
              {count.format(c.cachedInputTokens)} /{" "}
              {count.format(c.reportedInputTokens)}
            </b>
          </span>
          <span>
            <span>{t("monitor.cacheHitRequests")}</span>{" "}
            <b>
              {t("monitor.ratioTimes", { hits: c.hitAttempts, total: c.reportedAttempts })}
            </b>
          </span>
          <span>
            <span>{t("monitor.cacheZeroHit")}</span> <b>{t("monitor.countTimes", { count: misses })}</b>
          </span>
        </>
      )}
      {unknown > 0 && (
        <>
          <span>
            <span>{t("monitor.cacheMissingExcluded")}</span> <b>{t("monitor.countTimes", { count: unknown })}</b>
          </span>
          <span>
            <span>{t("monitor.cacheTotalInput")}</span> <b>{count.format(c.inputTokens)}</b>
          </span>
        </>
      )}
      {c.hitAttempts > 0 && misses > 0 && (
        <span className={inTooltip ? "monitor-cache-overall" : undefined}>
          <span>{t("monitor.cacheReuseHitsOnly")}</span> <b>{percent(c.cacheReuseRatio)}</b>
        </span>
      )}
    </>
  );
}

function renderCacheExplanation() {
  return (
    <span className="monitor-cache-explanation">
      <span>{t("monitor.cacheExplanation1")}</span>
      <span>{t("monitor.cacheExplanation2")}</span>
    </span>
  );
}

export function CacheHint() {
  useLocale();
  return (
    <Tooltip label={renderCacheExplanation()} className="monitor-cache-tooltip" preferLeftOf=".monitor-mini">
      <Button variant="ghost" size="xs" className="monitor-cache-hint" aria-label={t("monitor.cacheHintAria")}>
        <Info size={14} aria-hidden="true" />
      </Button>
    </Tooltip>
  );
}

export function CacheMetric({ totals }: { totals?: MonitorCacheTotals }) {
  const locale = useLocale();
  const detail = useMemo(
    () => (
      <>
        {renderCacheExplanation()}
        <span className="monitor-cache-detail">
          {totals && totals.attempts > 0 ? (
            <span className="monitor-cache-breakdown">
              <span>
                <span>{t("monitor.recentRequests", { count: totals.attempts })}</span>
                <b>{t("monitor.hitRateValue", { rate: percent(totals.cacheHitRatio) })}</b>
              </span>
              <CacheDetails totals={totals} inTooltip />
            </span>
          ) : t("monitor.noRequests")}
        </span>
      </>
    ),
    [totals, locale],
  );
  return (
    <Tooltip label={detail} className="monitor-cache-tooltip">
      <div
        className="monitor-mini-metric monitor-cache-metric"
        role="group"
        tabIndex={0}
      >
        <span className="monitor-cache-label">{t("monitor.cacheHitRate")}<Info size={13} aria-hidden="true" /></span>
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
  useLocale();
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
    return <div className="monitor-muted">{t("monitor.threadCacheReadError")}</div>;
  if (!totals) return <div className="monitor-muted">{t("monitor.threadCacheLoading")}</div>;
  if (!totals.attempts)
    return <div className="monitor-muted">{t("monitor.threadCacheEmpty")}</div>;
  return (
    <div className="monitor-thread-cache" aria-label={t("monitor.threadCacheAria")}>
      <strong>{t("monitor.threadTotalRequests", { count: totals.attempts })}</strong>
      <span>
        {t("monitor.cacheHitRate")} <b>{percent(totals.cacheHitRatio)}</b>
      </span>
      <CacheDetails totals={totals} />
    </div>
  );
}
