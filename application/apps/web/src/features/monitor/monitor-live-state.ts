import type {
  MonitorCockpitSnapshot,
  MonitorControlAction,
  MonitorLiveEvent,
  MonitorTokenAttempt,
} from "../../../../../packages/core/src/monitor.js";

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
    if (s.ts < cutoff) continue;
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
  entry.lastEventMs = nowMs;

  let scopeBucketsDelta: { sec: number; output: number; reasoning: number; tool: number } | null = null;
  const sec = Math.floor(nowMs / 1000);

  if (event.kind === "text" || event.kind === "reasoning" || event.kind === "tool") {
    entry.active = true;
    if (event.estimatedTokens > 0) {
      if (event.kind === "reasoning") {
        entry.estimatedReasoningTokens += event.estimatedTokens;
      } else {
        entry.estimatedOutputTokens += event.estimatedTokens;
      }
      entry.samples = [
        ...entry.samples.filter((s) => s.ts >= nowMs - RATE_WINDOW_MS),
        { ts: nowMs, tokens: event.estimatedTokens, kind: event.kind },
      ];
      const rate = computeLiveRate(entry.samples, nowMs);
      entry.historyTps = [...entry.historyTps.slice(-11), rate];
      scopeBucketsDelta = {
        sec,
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
): OscilloscopeBucket[] {
  const endSec = Math.floor(nowMs / 1000);
  const startSec = endSec - OSCILLOSCOPE_SECONDS + 1;
  const historical = new Map<number, { output: number; reasoning: number; tool: number }>();

  for (const a of attempts) {
    const ms = Date.parse(a.timestamp);
    if (!Number.isFinite(ms)) continue;
    const sec = Math.floor(ms / 1000);
    if (sec < startSec || sec > endSec) continue;
    if (bucketMap.has(sec)) continue;
    const prev = historical.get(sec) ?? { output: 0, reasoning: 0, tool: 0 };
    const reasoning = Math.max(0, a.reasoningTokens);
    const output = Math.max(0, a.outputTokens - reasoning);
    historical.set(sec, {
      output: prev.output + output,
      reasoning: prev.reasoning + reasoning,
      tool: prev.tool,
    });
  }

  const series: OscilloscopeBucket[] = [];
  for (let sec = startSec; sec <= endSec; sec++) {
    const src = bucketMap.get(sec) ?? historical.get(sec);
    const out = src?.output ?? 0;
    const reas = src?.reasoning ?? 0;
    const tool = src?.tool ?? 0;
    series.push({
      sec,
      outputTps: out,
      reasoningTps: reas,
      toolTps: tool,
      totalTps: out + reas + tool,
    });
  }
  return series;
}

export function phasePresentation(
  phase: string,
  toolName?: string | null,
): { label: string; tone: MonitorProcessRow["phaseTone"] } {
  const p = phase.toLowerCase();
  if (p === "reasoning") return { label: "推理中", tone: "reasoning" };
  if (p === "streaming_text" || p === "text") return { label: "输出中", tone: "streaming" };
  if (p === "generating_tool_call" || p === "tool") {
    return { label: toolName ? `调用 ${toolName}` : "调用工具", tone: "tool" };
  }
  if (p === "starting") return { label: "连接模型", tone: "streaming" };
  if (p === "settling" || p === "waiting_final_output") return { label: "收尾中", tone: "streaming" };
  if (p === "running" || p === "open" || p === "in_progress" || p === "active") {
    return { label: "执行中", tone: "streaming" };
  }
  if (p === "queued" || p === "runnable" || p === "pending" || p === "scheduled") {
    return { label: "排队中", tone: "queued" };
  }
  if (p === "paused" || p === "waiting" || p === "waiting_approval" || p === "deferred") {
    return { label: p === "waiting_approval" ? "待审批" : "已暂停", tone: "paused" };
  }
  if (p.includes("fail") || p.includes("error") || p.includes("cancel")) {
    return { label: "已中断", tone: "warn" };
  }
  if (p === "completed") return { label: "已完成", tone: "idle" };
  return { label: phase, tone: "idle" };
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
      "实时推理线程";
    const { label, tone } = phasePresentation(live.phase, live.toolName);
    const outTok = live.exactOutputTokens ?? live.estimatedOutputTokens;
    const reasTok = live.exactReasoningTokens ?? live.estimatedReasoningTokens;
    rows.push({
      id: `live:${live.key}`,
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
      model: cockpit?.processes.model ?? cockpit?.context.budget.model ?? null,
      requestMs: null,
      streamMs: null,
      ...(matchingJob
        ? {
            controlAction: {
              action: "job-cancel",
              targetId: matchingJob.id,
              label: "停止",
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
        phaseLabel: obj.readiness === "waiting" ? "等待前置" : pres.label,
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
        model: cockpit.processes.model,
        requestMs: null,
        streamMs: null,
        ...(obj.canPause
          ? { controlAction: { action: "objective-pause", targetId: obj.id, label: "暂停" } }
          : obj.canResume
            ? { controlAction: { action: "objective-resume", targetId: obj.id, label: "恢复" } }
            : {}),
      });
    }

    // 3. Scheduler threads & activations not yet represented by live telemetry
    for (const thread of cockpit.processes.threads) {
      if (coveredThreadIds.has(thread.id)) continue;
      const pres = phasePresentation(thread.status);
      const act = cockpit.processes.activations.find((a) => a.threadId === thread.id);
      const isLive = pres.tone === "streaming" || act?.status === "running";
      rows.push({
        id: `thread:${thread.id}`,
        tier: isLive ? 1 : 2,
        kind: "thread",
        title: thread.title || (thread.sessionId ? sessionTitles.get(thread.sessionId) : null) || thread.id,
        subtitle: thread.kind ?? "线程",
        phase: act?.status ?? thread.status,
        phaseLabel: act ? phasePresentation(act.status).label : pres.label,
        phaseTone: act ? phasePresentation(act.status).tone : pres.tone,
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
        model: cockpit.processes.model,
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
          ? { controlAction: { action: "job-cancel", targetId: job.id, label: "停止" } }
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
        title: del.title || `子任务 ${del.id.slice(0, 12)}`,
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
          ? { controlAction: { action: "delegation-cancel", targetId: del.id, label: "取消" } }
          : {}),
      });
    }

    // 5. Schedules
    for (const sched of cockpit.processes.schedules) {
      const eff = sched.effectiveStatus ?? sched.status;
      const intervalSub = sched.intervalSeconds ? `每 ${sched.intervalSeconds}s 执行` : "定时触发";
      if (eff === "rejected") {
        rows.push({
          id: `sched:${sched.id}`,
          tier: 3,
          kind: "schedule",
          title: sched.intent || `定时计划 ${sched.id.slice(0, 12)}`,
          subtitle: "原线程已结束 · 不会再调度",
          phase: "rejected",
          phaseLabel: "已失效",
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
            "原任务线程已结束，一次性计划无法派发，不会再自动调度",
          ...(sched.canCancel !== false
            ? {
                controlAction: {
                  action: "schedule-cancel",
                  targetId: sched.id,
                  expectedRevision: sched.revision ?? 1,
                  label: "清除",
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
          title: sched.intent || `定时计划 ${sched.id.slice(0, 12)}`,
          subtitle: sched.intervalSeconds ? `${intervalSub}（已暂停）` : "已暂停计划",
          phase: "paused",
          phaseLabel: "已暂停",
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
                  label: "取消",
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
          title: sched.intent || `定时计划 ${sched.id.slice(0, 12)}`,
          subtitle: intervalSub,
          phase: "queued",
          phaseLabel: "等待触发",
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
                  label: "取消",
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
        title: sched.intent || `定时计划 ${sched.id.slice(0, 12)}`,
        subtitle: intervalSub,
        phase: eff,
        phaseLabel:
          eff === "completed"
            ? "已完成"
            : eff === "cancelled"
              ? "已取消"
              : eff === "dispatched"
                ? "已派发"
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
        tier: 3,
        kind: "attempt",
        title: sessionName ?? attempt.model,
        subtitle: `${attempt.model}${attempt.threadId ? ` · ${attempt.threadId.slice(0, 14)}` : ""}`,
        phase: "completed",
        phaseLabel: "已完成",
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

  const filtered = activeOnly ? rows.filter((r) => r.tier === 1 || r.live) : rows;
  return filtered.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const rateA = a.tokensPerSec ?? -1;
    const rateB = b.tokensPerSec ?? -1;
    if (a.tier === 1 && rateA !== rateB) return rateB - rateA;
    const tA = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const tB = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    return (Number.isFinite(tB) ? tB : 0) - (Number.isFinite(tA) ? tA : 0);
  });
}
