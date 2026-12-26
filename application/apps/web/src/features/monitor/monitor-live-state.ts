import { summarizeMonitorAttempts } from "../../../../../packages/core/src/monitor.js";
import { t } from "../../i18n/index.js";
import type {
  MonitorCockpitSnapshot,
  MonitorControlAction,
  MonitorLiveEvent,
  MonitorTokenAttempt,
  MonitorTokensSnapshot,
  MonitorTurnTiming,
} from "../../../../../packages/core/src/monitor.js";

/** Keep the live window bounded. Paging backward belongs to the history view. */
export function mergeLiveUsage(
  head: MonitorCockpitSnapshot,
  attempt: MonitorTokenAttempt,
): MonitorCockpitSnapshot {
  const tokens = mergeTokenWindow(head.tokens, attempt);
  return tokens === head.tokens ? head : { ...head, tokens };
}

export function mergeTokenWindow(
  tokens: MonitorTokensSnapshot,
  attempt: MonitorTokenAttempt,
): MonitorTokensSnapshot {
  if (tokens.attempts.some((row) => row.eventId === attempt.eventId)) return tokens;
  const attempts = [attempt, ...tokens.attempts].sort((a, b) => b.sequence - a.sequence);
  const overflow = attempts.length > tokens.windowLimit;
  if (overflow && attempts.pop() === attempt) return tokens;
  // The model-usage API uses the oldest visible sequence as its exclusive cursor.
  const cursor = overflow ? attempts.at(-1)?.sequence : tokens.nextBeforeSequence;
  return {
    ...tokens,
    attempts,
    ...summarizeMonitorAttempts(attempts),
    hasMore: !!cursor,
    nextBeforeSequence: cursor || null,
  };
}

export type LiveRateSample = {
  ts: number;
  tokens: number;
  kind: "text" | "reasoning" | "tool";
};

export type LiveThreadTelemetry = {
  key: string;
  attemptId: string;
  sessionId: string | null;
  threadId: string | null;
  activationId: string | null;
  rootTurnId: string | null;
  phase: string;
  toolName: string | null;
  model: string | null;
  startedAtMs: number;
  lastEventMs: number;
  estimatedOutputTokens: number;
  estimatedReasoningTokens: number;
  exactOutputTokens: number | null;
  exactInputTokens: number | null;
  exactCachedTokens: number | null;
  exactReasoningTokens: number | null;
  active: boolean;
  failed: boolean;
  samples: LiveRateSample[];
  historyTps: number[];
};

export type OscilloscopeBucket = {
  sec: number;
  outputTps: number;
  reasoningTps: number;
  toolTps: number;
  totalTps: number;
};

export type MonitorProcessRow = {
  id: string;
  threadId?: string | null;
  tier: 1 | 2 | 3;
  kind: "thread" | "objective" | "job" | "delegation" | "schedule" | "attempt";
  title: string;
  subtitle: string;
  phase: string;
  phaseLabel: string;
  phaseTone: "streaming" | "reasoning" | "tool" | "queued" | "paused" | "warn" | "idle";
  live: boolean;
  estimated: boolean;
  tokensPerSec: number | null;
  sparkline: number[];
  inputTokens: number | null;
  cachedTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  elapsedMs: number | null;
  updatedAt: string | null;
  model: string | null;
  requestMs: number | null;
  streamMs: number | null;
  detailNote?: string | null;
  controlAction?: {
    action: MonitorControlAction;
    targetId: string;
    expectedRevision?: number;
    label: string;
  };
  secondaryControl?: {
    action: MonitorControlAction;
    targetId: string;
    expectedRevision?: number;
    label: string;
  };
};

const RATE_WINDOW_MS = 2500;
const OSCILLOSCOPE_SECONDS = 60;

export function threadKeyForEvent(event: {
  threadId: string | null;
  sessionId: string | null;
  attemptId: string;
}): string {
  return event.threadId ?? event.sessionId ?? event.attemptId;
}

export function computeLiveRate(
  samples: readonly LiveRateSample[],
  nowMs: number,
): number {
  const cutoff = nowMs - RATE_WINDOW_MS;
  let total = 0;
  let earliest = nowMs;
  for (const s of samples) {
    if (s.ts < cutoff || s.ts > nowMs) continue;
    total += s.tokens;
    if (s.ts < earliest) earliest = s.ts;
  }
  if (total <= 0) return 0;
  const elapsedSec = Math.max(0.4, (nowMs - earliest) / 1000);
  return Math.round((total / elapsedSec) * 10) / 10;
}

export function applyLiveMonitorEvent(
  prevMap: Map<string, LiveThreadTelemetry>,
  event: MonitorLiveEvent,
  nowMs = Date.now(),
): {
  threads: Map<string, LiveThreadTelemetry>;
  scopeBucketsDelta: { sec: number; output: number; reasoning: number; tool: number } | null;
  usageAttempt: MonitorTokenAttempt | null;
  needsCockpitRefresh: boolean;
} {
  if (event.type === "connected") {
    return {
      threads: prevMap,
      scopeBucketsDelta: null,
      usageAttempt: null,
      needsCockpitRefresh: false,
    };
  }
  if (event.type === "lifecycle") {
    return {
      threads: prevMap,
      scopeBucketsDelta: null,
      usageAttempt: null,
      needsCockpitRefresh: true,
    };
  }
  if (event.type === "model-usage") {
    const next = new Map(prevMap);
    const key = threadKeyForEvent({
      threadId: event.attempt.threadId,
      sessionId: event.attempt.sessionId,
      attemptId: event.attempt.eventId,
    });
    const existing = next.get(key);
    if (existing) {
      next.set(key, {
        ...existing,
        active: false,
        phase: "completed",
        exactOutputTokens: event.attempt.outputTokens,
        exactInputTokens: event.attempt.inputTokens,
        exactCachedTokens: event.attempt.cachedInputTokens,
        exactReasoningTokens: event.attempt.reasoningTokens,
        ...(event.attempt.model ? { model: event.attempt.model } : {}),
        lastEventMs: nowMs,
      });
    }
    return {
      threads: next,
      scopeBucketsDelta: null,
      usageAttempt: event.attempt,
      needsCockpitRefresh: false,
    };
  }
  if (event.type === "attempt-state") {
    const next = new Map(prevMap);
    const key = threadKeyForEvent(event);
    const prev = next.get(key);
    const entry: LiveThreadTelemetry = prev
      ? { ...prev }
      : {
          key,
          attemptId: event.attemptId,
          sessionId: event.sessionId,
          threadId: event.threadId,
          activationId: event.activationId,
          rootTurnId: null,
          phase: event.phase,
          toolName: null,
          model: event.model ?? null,
          startedAtMs: nowMs,
          lastEventMs: nowMs,
          estimatedOutputTokens: 0,
          estimatedReasoningTokens: 0,
          exactOutputTokens: null,
          exactInputTokens: null,
          exactCachedTokens: null,
          exactReasoningTokens: null,
          active: true,
          failed: false,
          samples: [],
          historyTps: [],
        };
    entry.phase = event.phase;
    if (event.model) entry.model = event.model;
    entry.lastEventMs = nowMs;
    if (event.phase === "completed" || event.phase === "failed") {
      entry.active = false;
      entry.failed = event.phase === "failed";
    }
    next.set(key, entry);
    return {
      threads: next,
      scopeBucketsDelta: null,
      usageAttempt: null,
      needsCockpitRefresh: false,
    };
  }

  // stream-delta
  const next = new Map(prevMap);
  const key = threadKeyForEvent(event);
  const prev = next.get(key);
  const isNewAttempt = !prev || prev.attemptId !== event.attemptId || !prev.active;
  const entry: LiveThreadTelemetry =
    event.kind === "started" && isNewAttempt
      ? {
          key,
          attemptId: event.attemptId,
          sessionId: event.sessionId,
          threadId: event.threadId,
          activationId: event.activationId,
          rootTurnId: event.rootTurnId,
          phase: event.phase ?? "starting",
          toolName: null,
          model: event.model ?? null,
          startedAtMs: nowMs,
          lastEventMs: nowMs,
          estimatedOutputTokens: 0,
          estimatedReasoningTokens: 0,
          exactOutputTokens: null,
          exactInputTokens: null,
          exactCachedTokens: null,
          exactReasoningTokens: null,
          active: true,
          failed: false,
          samples: [],
          historyTps: [],
        }
      : prev
        ? { ...prev, samples: [...prev.samples], historyTps: [...prev.historyTps] }
        : {
            key,
            attemptId: event.attemptId,
            sessionId: event.sessionId,
            threadId: event.threadId,
            activationId: event.activationId,
            rootTurnId: event.rootTurnId,
            phase: event.phase ?? "starting",
            toolName: null,
            model: event.model ?? null,
            startedAtMs: nowMs,
            lastEventMs: nowMs,
            estimatedOutputTokens: 0,
            estimatedReasoningTokens: 0,
            exactOutputTokens: null,
            exactInputTokens: null,
            exactCachedTokens: null,
            exactReasoningTokens: null,
            active: true,
            failed: false,
            samples: [],
            historyTps: [],
          };

  entry.attemptId = event.attemptId;
  if (event.sessionId) entry.sessionId = event.sessionId;
  if (event.threadId) entry.threadId = event.threadId;
  if (event.activationId) entry.activationId = event.activationId;
  if (event.rootTurnId) entry.rootTurnId = event.rootTurnId;
  if (event.phase) entry.phase = event.phase;
  if (event.toolName) entry.toolName = event.toolName;
  if (event.model) entry.model = event.model;
  entry.lastEventMs = nowMs;

  let scopeBucketsDelta: { sec: number; output: number; reasoning: number; tool: number } | null = null;
  // Use the Runtime observation time, not the instant a queued batch was
  // delivered to this renderer. Never turn a missing timestamp into a spike.
  const sampledAt = Date.parse(event.at);
  if (event.kind === "text" || event.kind === "reasoning" || event.kind === "tool") {
    entry.active = true;
    if (event.estimatedTokens > 0 && Number.isFinite(sampledAt)) {
      if (event.kind === "reasoning") {
        entry.estimatedReasoningTokens += event.estimatedTokens;
      } else {
        entry.estimatedOutputTokens += event.estimatedTokens;
      }
      entry.samples = [
        ...entry.samples.filter((s) => s.ts >= nowMs - RATE_WINDOW_MS),
        { ts: sampledAt, tokens: event.estimatedTokens, kind: event.kind },
      ];
      const rate = computeLiveRate(entry.samples, nowMs);
      entry.historyTps = [...entry.historyTps.slice(-11), rate];
      scopeBucketsDelta = {
        sec: Math.floor(sampledAt / 1000),
        output: event.kind === "text" ? event.estimatedTokens : 0,
        reasoning: event.kind === "reasoning" ? event.estimatedTokens : 0,
        tool: event.kind === "tool" ? event.estimatedTokens : 0,
      };
    }
  } else if (event.kind === "usage") {
    if (event.exactOutputTokens !== undefined) entry.exactOutputTokens = event.exactOutputTokens;
    if (event.exactInputTokens !== undefined) entry.exactInputTokens = event.exactInputTokens;
    if (event.exactCachedTokens !== undefined) entry.exactCachedTokens = event.exactCachedTokens;
    if (event.exactReasoningTokens !== undefined) entry.exactReasoningTokens = event.exactReasoningTokens;
  } else if (event.kind === "completed" || event.kind === "failed") {
    entry.active = false;
    entry.failed = event.kind === "failed";
    entry.phase = event.kind;
  }

  next.set(key, entry);
  return {
    threads: next,
    scopeBucketsDelta,
    usageAttempt: null,
    needsCockpitRefresh: false,
  };
}

export function buildOscilloscopeSeries(
  bucketMap: ReadonlyMap<number, { output: number; reasoning: number; tool: number }>,
  attempts: readonly MonitorTokenAttempt[],
  nowMs: number,
  recentTurns: readonly MonitorTurnTiming[] = [],
): OscilloscopeBucket[] {
  const endSec = Math.floor(nowMs / 1000);
  const startSec = endSec - OSCILLOSCOPE_SECONDS + 1;
  const historical = new Map<number, { output: number; reasoning: number; tool: number }>();
  const usedTurnIds = new Set<string>();

  for (const a of attempts) {
    const ms = Date.parse(a.timestamp);
    if (!Number.isFinite(ms) || a.outputTokens <= 0) continue;
    const attemptEndSec = Math.floor(ms / 1000);
    if (attemptEndSec < startSec || attemptEndSec - OSCILLOSCOPE_SECONDS > endSec) continue;

    // 匹配该次调用的实际耗时（与 runtime.ts 吞吐统计同口径），无耗时数据时不将整次输出总额伪造成单秒 tok/s 峰值
    const match = recentTurns.find((turn) => {
      if (usedTurnIds.has(turn.rootTurnId)) return false;
      if (a.sessionId && turn.sessionId !== a.sessionId) return false;
      const msDur = turn.streamMs ?? turn.requestMs;
      if (!msDur || msDur < 50) return false;
      const turnMs = Date.parse(turn.updatedAt);
      return Number.isFinite(turnMs) && Math.abs(turnMs - ms) <= 30_000;
    });
    if (!match) continue;
    usedTurnIds.add(match.rootTurnId);

    const durationMs = (match.streamMs ?? match.requestMs)!;
    const durationSecExact = durationMs / 1000;
    const reasoningTokens = Math.max(0, a.reasoningTokens);
    const textOutputTokens = Math.max(0, a.outputTokens - reasoningTokens);
    const reasoningRate = reasoningTokens / durationSecExact;
    const outputRate = textOutputTokens / durationSecExact;

    const spanSecs = Math.min(
      OSCILLOSCOPE_SECONDS,
      Math.max(1, Math.round(durationSecExact)),
    );
    const attemptStartSec = attemptEndSec - spanSecs + 1;
    const fromSec = Math.max(startSec, attemptStartSec);
    const toSec = Math.min(endSec, attemptEndSec);
    for (let sec = fromSec; sec <= toSec; sec++) {
      if (bucketMap.has(sec)) continue;
      const prev = historical.get(sec) ?? { output: 0, reasoning: 0, tool: 0 };
      historical.set(sec, {
        output: prev.output + outputRate,
        reasoning: prev.reasoning + reasoningRate,
        tool: prev.tool,
      });
    }
  }

  const round1 = (v: number) => Math.round(v * 10) / 10;
  const series: OscilloscopeBucket[] = [];
  for (let sec = startSec; sec <= endSec; sec++) {
    const src = bucketMap.get(sec) ?? historical.get(sec);
    const out = round1(src?.output ?? 0);
    const reas = round1(src?.reasoning ?? 0);
    const tool = round1(src?.tool ?? 0);
    series.push({
      sec,
      outputTps: out,
      reasoningTps: reas,
      toolTps: tool,
      totalTps: round1(out + reas + tool),
    });
  }
  return series;
}

export function phasePresentation(
  phase: string,
  toolName?: string | null,
): { label: string; tone: MonitorProcessRow["phaseTone"] } {
  const p = phase.toLowerCase();
  if (p === "reasoning") return { label: t("monitor.phase.reasoning"), tone: "reasoning" };
  if (p === "streaming_text" || p === "text") return { label: t("monitor.phase.streaming"), tone: "streaming" };
  if (p === "generating_tool_call" || p === "tool") {
    return { label: toolName ? t("monitor.phase.callingTool", { tool: toolName }) : t("monitor.phase.tool"), tone: "tool" };
  }
  if (p === "starting") return { label: t("monitor.phase.starting"), tone: "streaming" };
  if (p === "settling" || p === "waiting_final_output") return { label: t("monitor.phase.settling"), tone: "streaming" };
  if (p === "running" || p === "open" || p === "in_progress" || p === "active" || p === "leased") {
    return { label: t("monitor.phase.running"), tone: "streaming" };
  }
  if (p === "queued" || p === "runnable" || p === "pending" || p === "scheduled") {
    return { label: t("monitor.phase.queued"), tone: "queued" };
  }
  if (p === "waiting") {
    return { label: t("monitor.phase.waiting"), tone: "paused" };
  }
  if (p === "suspended") {
    return { label: t("monitor.phase.suspended"), tone: "paused" };
  }
  if (p === "blocked") {
    return { label: t("monitor.phase.blocked"), tone: "paused" };
  }
  if (p === "paused" || p === "waiting_approval" || p === "deferred") {
    return { label: p === "waiting_approval" ? t("monitor.phase.waitingApproval") : t("monitor.phase.paused"), tone: "paused" };
  }
  if (p === "idle") {
    return { label: t("monitor.phase.idle"), tone: "idle" };
  }
  if (p.includes("fail") || p.includes("error") || p.includes("cancel")) {
    return { label: t("monitor.phase.interrupted"), tone: "warn" };
  }
  if (p === "completed") return { label: t("monitor.phase.completed"), tone: "idle" };
  return { label: phase, tone: "idle" };
}

export function formatThreadKindLabel(kind: string | null): string {
  if (!kind) return t("monitor.threadKind.default");
  if (kind === "dialogue_turn") return t("monitor.threadKind.dialogue");
  if (kind === "execution") return t("monitor.threadKind.execution");
  if (kind === "objective_evaluation") return t("monitor.threadKind.objectiveEval");
  return kind;
}

export function isRunningProcess(row: MonitorProcessRow) {
  return row.tier === 1 || row.live;
}

export function buildUnifiedProcessRows(
  cockpit: MonitorCockpitSnapshot | null,
  liveThreads: ReadonlyMap<string, LiveThreadTelemetry>,
  nowMs: number,
  activeOnly = false,
): MonitorProcessRow[] {
  const sessionTitles = new Map<string, string>();
  if (cockpit) {
    for (const s of cockpit.context.sessions) {
      sessionTitles.set(s.id, s.title);
    }
  }
  const rows: MonitorProcessRow[] = [];
  const coveredThreadIds = new Set<string>();
  const coveredSessionIds = new Set<string>();

  // 1. Live streaming threads
  for (const live of liveThreads.values()) {
    const rate = live.active ? computeLiveRate(live.samples, nowMs) : null;
    const isActive = live.active && nowMs - live.lastEventMs < 60_000;
    if (!isActive && nowMs - live.lastEventMs > 120_000) continue;
    if (live.threadId) coveredThreadIds.add(live.threadId);
    if (live.sessionId) coveredSessionIds.add(live.sessionId);
    const matchingThread = cockpit?.processes.threads.find((t) => t.id === live.threadId);
    const matchingJob = cockpit?.processes.jobs.find(
      (j) => j.sessionId && j.sessionId === live.sessionId && j.canCancel,
    );
    const title =
      matchingThread?.title ??
      (live.sessionId ? sessionTitles.get(live.sessionId) : null) ??
      t("monitor.liveInferenceThread");
    const { label, tone } = phasePresentation(live.phase, live.toolName);
    // Deltas count reasoning separately. A provider's final output already includes it.
    const outTok = live.exactOutputTokens ??
      (live.estimatedOutputTokens + live.estimatedReasoningTokens);
    const reasTok = live.exactReasoningTokens ?? live.estimatedReasoningTokens;
    rows.push({
      id: `live:${live.key}`,
      threadId: live.threadId,
      tier: isActive ? 1 : 3,
      kind: "thread",
      title,
      subtitle: live.threadId ?? live.sessionId ?? live.attemptId,
      phase: live.phase,
      phaseLabel: label,
      phaseTone: tone,
      live: isActive,
      estimated: live.exactOutputTokens === null,
      tokensPerSec: rate,
      sparkline: live.historyTps,
      inputTokens: live.exactInputTokens,
      cachedTokens: live.exactCachedTokens,
      outputTokens: outTok,
      reasoningTokens: reasTok,
      totalTokens:
        (live.exactInputTokens ?? 0) + outTok > 0
          ? (live.exactInputTokens ?? 0) + outTok
          : null,
      elapsedMs: Math.max(0, (isActive ? nowMs : live.lastEventMs) - live.startedAtMs),
      updatedAt: new Date(live.lastEventMs).toISOString(),
      model: live.model ?? matchingThread?.model ?? cockpit?.processes.model ?? cockpit?.context.budget.model ?? null,
      requestMs: null,
      streamMs: null,
      ...(matchingJob
        ? {
            controlAction: {
              action: "job-cancel",
              targetId: matchingJob.id,
              label: t("monitor.action.stop"),
            },
          }
        : {}),
    });
  }

  if (cockpit) {
    // 2. Active Objectives
    for (const obj of cockpit.processes.objectives) {
      const pres = phasePresentation(obj.status);
      const isLive = pres.tone === "streaming" || obj.readiness === "runnable";
      rows.push({
        id: `obj:${obj.id}`,
        tier: isLive ? 1 : 2,
        kind: "objective",
        title: obj.title || obj.id,
        subtitle: obj.sessionId ? (sessionTitles.get(obj.sessionId) ?? obj.id) : obj.id,
        phase: obj.status,
        phaseLabel: obj.readiness === "waiting" ? t("monitor.phase.waitingPrerequisite") : pres.label,
        phaseTone: pres.tone,
        live: isLive,
        estimated: false,
        tokensPerSec: null,
        sparkline: [],
        inputTokens: null,
        cachedTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        elapsedMs: null,
        updatedAt: obj.updatedAt,
        model: obj.model ?? cockpit.processes.model,
        requestMs: null,
        streamMs: null,
        ...(obj.canPause
          ? { controlAction: { action: "objective-pause", targetId: obj.id, label: t("monitor.action.pause") } }
          : obj.canResume
            ? { controlAction: { action: "objective-resume", targetId: obj.id, label: t("monitor.action.resume") } }
            : {}),
      });
    }

    // 3. Scheduler threads & activations not yet represented by live telemetry
    for (const thread of cockpit.processes.threads) {
      if (coveredThreadIds.has(thread.id)) continue;
      const act = cockpit.processes.activations.find((a) => a.threadId === thread.id);
      const effectivePhase = act?.status ?? thread.status;
      const effectivePres = phasePresentation(effectivePhase);
      const isLive =
        effectivePres.tone === "streaming" ||
        effectivePres.tone === "reasoning" ||
        effectivePres.tone === "tool";
      const threadModel = thread.model ?? null;
      const kindLabel = formatThreadKindLabel(thread.kind);
      rows.push({
        id: `thread:${thread.id}`,
        threadId: thread.id,
        tier: isLive ? 1 : 2,
        kind: "thread",
        title: thread.title || (thread.sessionId ? sessionTitles.get(thread.sessionId) : null) || thread.id,
        subtitle: threadModel ? `${kindLabel} · ${threadModel}` : kindLabel,
        phase: effectivePhase,
        phaseLabel: effectivePres.label,
        phaseTone: effectivePres.tone,
        live: isLive,
        estimated: false,
        tokensPerSec: null,
        sparkline: [],
        inputTokens: null,
        cachedTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        elapsedMs: null,
        updatedAt: thread.updatedAt,
        model: threadModel ?? cockpit.processes.model,
        requestMs: null,
        streamMs: null,
      });
    }

    // 4. Jobs & Delegations
    for (const job of cockpit.processes.jobs) {
      const pres = phasePresentation(job.status);
      const isLive = pres.tone === "streaming";
      rows.push({
        id: `job:${job.id}`,
        tier: isLive ? 1 : 2,
        kind: "job",
        title: job.targetId ? `${job.kind} · ${job.targetId}` : job.kind,
        subtitle: job.sessionId ? (sessionTitles.get(job.sessionId) ?? job.id) : job.id,
        phase: job.status,
        phaseLabel: pres.label,
        phaseTone: pres.tone,
        live: isLive,
        estimated: false,
        tokensPerSec: null,
        sparkline: [],
        inputTokens: null,
        cachedTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        elapsedMs: null,
        updatedAt: job.updatedAt,
        model: null,
        requestMs: null,
        streamMs: null,
        ...(job.canCancel
          ? { controlAction: { action: "job-cancel", targetId: job.id, label: t("monitor.action.stop") } }
          : {}),
      });
    }

    for (const del of cockpit.processes.delegations) {
      const pres = phasePresentation(del.status);
      const isLive = pres.tone === "streaming";
      rows.push({
        id: `del:${del.id}`,
        tier: isLive ? 1 : 2,
        kind: "delegation",
        title:
          del.title?.trim() === "@original"
            ? t("execution.sealed.historicalTitle")
            : del.title ||
              t("monitor.delegationDefaultTitle", { id: del.id.slice(0, 12) }),
        subtitle: del.childContextId ?? del.id,
        phase: del.status,
        phaseLabel: pres.label,
        phaseTone: pres.tone,
        live: isLive,
        estimated: false,
        tokensPerSec: null,
        sparkline: [],
        inputTokens: null,
        cachedTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        elapsedMs: null,
        updatedAt: del.updatedAt,
        model: null,
        requestMs: null,
        streamMs: null,
        ...(del.canCancel
          ? { controlAction: { action: "delegation-cancel", targetId: del.id, label: t("monitor.action.cancel") } }
          : {}),
      });
    }

    // 5. Schedules
    for (const sched of cockpit.processes.schedules) {
      const eff = sched.effectiveStatus ?? sched.status;
      const intervalSub = sched.intervalSeconds ? t("monitor.scheduleInterval", { seconds: sched.intervalSeconds }) : t("monitor.scheduleTrigger");
      if (eff === "rejected") {
        rows.push({
          id: `sched:${sched.id}`,
          tier: 3,
          kind: "schedule",
          title: sched.intent || t("monitor.scheduleDefaultTitle", { id: sched.id.slice(0, 12) }),
          subtitle: t("monitor.scheduleRejectedSubtitle"),
          phase: "rejected",
          phaseLabel: t("monitor.phase.expired"),
          phaseTone: "idle",
          live: false,
          estimated: false,
          tokensPerSec: null,
          sparkline: [],
          inputTokens: null,
          cachedTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          totalTokens: null,
          elapsedMs: null,
          updatedAt: sched.rejectedAt ?? sched.updatedAt,
          model: null,
          requestMs: null,
          streamMs: null,
          detailNote:
            sched.rejectionMessage ??
            t("monitor.scheduleRejectedNote"),
          ...(sched.canCancel !== false
            ? {
                controlAction: {
                  action: "schedule-cancel",
                  targetId: sched.id,
                  expectedRevision: sched.revision ?? 1,
                  label: t("monitor.action.clear"),
                },
              }
            : {}),
        });
        continue;
      }
      if (eff === "paused") {
        rows.push({
          id: `sched:${sched.id}`,
          tier: 2,
          kind: "schedule",
          title: sched.intent || t("monitor.scheduleDefaultTitle", { id: sched.id.slice(0, 12) }),
          subtitle: sched.intervalSeconds ? t("monitor.schedulePausedInterval", { interval: intervalSub }) : t("monitor.schedulePausedSubtitle"),
          phase: "paused",
          phaseLabel: t("monitor.phase.paused"),
          phaseTone: "paused",
          live: false,
          estimated: false,
          tokensPerSec: null,
          sparkline: [],
          inputTokens: null,
          cachedTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          totalTokens: null,
          elapsedMs: null,
          updatedAt: sched.notBefore ?? sched.updatedAt,
          model: null,
          requestMs: null,
          streamMs: null,
          ...(sched.canCancel !== false
            ? {
                controlAction: {
                  action: "schedule-cancel",
                  targetId: sched.id,
                  expectedRevision: sched.revision ?? 1,
                  label: t("monitor.action.cancel"),
                },
              }
            : {}),
        });
        continue;
      }
      if (eff === "queued") {
        rows.push({
          id: `sched:${sched.id}`,
          tier: 2,
          kind: "schedule",
          title: sched.intent || t("monitor.scheduleDefaultTitle", { id: sched.id.slice(0, 12) }),
          subtitle: intervalSub,
          phase: "queued",
          phaseLabel: t("monitor.phase.awaitingTrigger"),
          phaseTone: "queued",
          live: false,
          estimated: false,
          tokensPerSec: null,
          sparkline: [],
          inputTokens: null,
          cachedTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          totalTokens: null,
          elapsedMs: null,
          updatedAt: sched.notBefore ?? sched.updatedAt,
          model: null,
          requestMs: null,
          streamMs: null,
          ...(sched.canCancel !== false
            ? {
                controlAction: {
                  action: "schedule-cancel",
                  targetId: sched.id,
                  expectedRevision: sched.revision ?? 1,
                  label: t("monitor.action.cancel"),
                },
              }
            : {}),
        });
        continue;
      }
      const terminalPres = phasePresentation(eff);
      rows.push({
        id: `sched:${sched.id}`,
        tier: 3,
        kind: "schedule",
        title: sched.intent || t("monitor.scheduleDefaultTitle", { id: sched.id.slice(0, 12) }),
        subtitle: intervalSub,
        phase: eff,
        phaseLabel:
          eff === "completed"
            ? t("monitor.phase.completed")
            : eff === "cancelled"
              ? t("monitor.phase.cancelled")
              : eff === "dispatched"
                ? t("monitor.phase.dispatched")
                : terminalPres.label,
        phaseTone: "idle",
        live: false,
        estimated: false,
        tokensPerSec: null,
        sparkline: [],
        inputTokens: null,
        cachedTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        elapsedMs: null,
        updatedAt: sched.notBefore ?? sched.updatedAt,
        model: null,
        requestMs: null,
        streamMs: null,
      });
    }

    // 6. Recent completed model attempts (Tier 3 backdrop)
    for (const attempt of cockpit.tokens.attempts.slice(0, 15)) {
      if (attempt.threadId && coveredThreadIds.has(attempt.threadId)) {
        const live = liveThreads.get(attempt.threadId);
        if (live && live.active) continue;
      }
      const turn = cockpit.tokens.recentTurns.find((t) => {
        if (attempt.sessionId && t.sessionId !== attempt.sessionId) return false;
        const ams = Date.parse(attempt.timestamp);
        const tms = Date.parse(t.updatedAt);
        return Number.isFinite(ams) && Number.isFinite(tms) && Math.abs(ams - tms) <= 30_000;
      });
      const durationMs = turn?.streamMs ?? turn?.requestMs ?? null;
      const tps =
        durationMs && durationMs >= 50 && attempt.outputTokens > 0
          ? Math.round((attempt.outputTokens / (durationMs / 1000)) * 10) / 10
          : null;
      const sessionName = attempt.sessionId ? sessionTitles.get(attempt.sessionId) : null;
      rows.push({
        id: `att:${attempt.eventId}`,
        threadId: attempt.threadId,
        tier: 3,
        kind: "attempt",
        title: sessionName ?? attempt.model,
        subtitle: `${attempt.model}${attempt.threadId ? ` · ${attempt.threadId.slice(0, 14)}` : ""}`,
        phase: "completed",
        phaseLabel: t("monitor.phase.completed"),
        phaseTone: "idle",
        live: false,
        estimated: false,
        tokensPerSec: tps,
        sparkline: [],
        inputTokens: attempt.inputTokens,
        cachedTokens: attempt.cachedInputTokens,
        outputTokens: attempt.outputTokens,
        reasoningTokens: attempt.reasoningTokens,
        totalTokens: attempt.totalTokens,
        elapsedMs: durationMs,
        updatedAt: attempt.timestamp,
        model: attempt.model,
        requestMs: turn?.requestMs ?? null,
        streamMs: turn?.streamMs ?? null,
      });
    }
  }

  const filtered = activeOnly ? rows.filter(isRunningProcess) : rows;
  const sorted = filtered.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const rateA = a.tokensPerSec ?? -1;
    const rateB = b.tokensPerSec ?? -1;
    if (a.tier === 1 && rateA !== rateB) return rateB - rateA;
    const tA = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const tB = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    return (Number.isFinite(tB) ? tB : 0) - (Number.isFinite(tA) ? tA : 0);
  });
  const seenRowIds = new Set<string>();
  return sorted.filter((row) => {
    if (seenRowIds.has(row.id)) return false;
    seenRowIds.add(row.id);
    return true;
  });
}
