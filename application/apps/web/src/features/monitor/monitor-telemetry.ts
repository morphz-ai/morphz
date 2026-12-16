import type { MonitorLiveEvent, MonitorTokensSnapshot } from '../../../../../packages/core/src/monitor.js';
import { applyLiveMonitorEvent, buildOscilloscopeSeries, computeLiveRate, type LiveThreadTelemetry } from './monitor-live-state.js';

// Separate the high-frequency presentation clock from the usage window: a text
// delta should not rerender the pricing editor and all 25 request tooltips.
export function createTelemetry() {
  const listeners = new Set<() => void>();
  const buckets = new Map<number, { output: number; reasoning: number; tool: number }>();
  let liveThreads = new Map<string, LiveThreadTelemetry>();
  let tokens: MonitorTokensSnapshot | null = null;
  let tick: ReturnType<typeof setTimeout> | undefined;
  function measure(nowMs: number) {
    const series = buildOscilloscopeSeries(buckets, tokens?.attempts ?? [], nowMs, tokens?.recentTurns ?? []);
    let total = 0, hasActiveLiveThreads = false;
    for (const [key, thread] of liveThreads) {
      if (nowMs - thread.lastEventMs >= 90_000) {
        liveThreads = new Map(liveThreads);
        liveThreads.delete(key);
      } else if (thread.active && nowMs - thread.lastEventMs < 60_000) {
        hasActiveLiveThreads = true;
        total += computeLiveRate(thread.samples, nowMs);
      }
    }
    const liveTotalTps = Math.round(total * 10) / 10;
    const displayTps = liveTotalTps || (tokens?.throughput.latestTokensPerSec ?? tokens?.throughput.avgTokensPerSec ?? null);
    // The chart may include historical per-request means. They affect its
    // scale, but only timed stream samples can establish a one-second peak.
    let seriesPeak = 0;
    let sampledPeak: number | null = null;
    for (const point of series) {
      seriesPeak = Math.max(seriesPeak, point.totalTps);
      if (buckets.has(point.sec)) sampledPeak = Math.max(sampledPeak ?? 0, point.totalTps);
    }
    return { liveThreads, nowMs, series, seriesPeak, sampledPeak, liveTotalTps, displayTps, hasActiveLiveThreads };
  }
  let value = measure(Date.now());
  function update(now = Date.now()) {
    value = measure(now);
    if (!listeners.size) return;
    if (!tick && (value.hasActiveLiveThreads || value.seriesPeak > 0)) {
      tick = setTimeout(() => { tick = undefined; update(); }, 500);
    }
    listeners.forEach(notify => notify());
  }
  return {
    snapshot: () => value,
    subscribe(notify: () => void) {
      listeners.add(notify);
      if (listeners.size === 1) update();
      return () => {
        listeners.delete(notify);
        if (!listeners.size) { clearTimeout(tick); tick = undefined; }
      };
    },
    reset() {
      clearTimeout(tick);
      tick = undefined;
      buckets.clear();
      tokens = null;
      liveThreads = new Map();
      value = measure(Date.now());
    },
    setWindow(next: MonitorTokensSnapshot) { tokens = next; update(); },
    receive(event: MonitorLiveEvent) {
      if (!listeners.size || event.type === 'lifecycle') return;
      const now = Date.now();
      const applied = applyLiveMonitorEvent(liveThreads, event, now);
      liveThreads = applied.threads;
      const d = applied.scopeBucketsDelta;
      if (d) {
        const prev = buckets.get(d.sec);
        buckets.set(d.sec, {
          output: (prev?.output ?? 0) + d.output,
          reasoning: (prev?.reasoning ?? 0) + d.reasoning,
          tool: (prev?.tool ?? 0) + d.tool,
        });
        for (const sec of buckets.keys()) if (sec < d.sec - 90) buckets.delete(sec);
      }
      update(now);
    },
  };
}
