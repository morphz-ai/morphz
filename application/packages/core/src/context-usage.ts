/** Common projection of Runtime facts for the two composers. No UI, SDK,
 * transport or validation-library dependency. Never retain raw Provider data. */
export const contextTokenAccuracies = [
  "exact",
  "local-tokenizer-estimate",
  "usage-calibrated-estimate",
  "heuristic-estimate",
] as const;

type Scope = { contextId: string; sessionId: string; model: string };
export type ContextUsage = Scope & {
  physicalModel: string;
  inputTokens: number;
  accuracy: (typeof contextTokenAccuracies)[number];
  measuredAt: string;
  sequence?: number;
  attemptId?: string;
  providerReported?: boolean;
  /** A receipt can arrive before the request during WS/history catch-up. */
  receiptOnly?: boolean;
};

const kilo = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
export function formatContextCapacity(tokens: number) {
  if (tokens < 1024) return String(tokens);
  const value = tokens / 1024;
  return `${kilo.format(value)}K`;
}

/** Runtime stores an input limit. Only restore an output allowance when
 * it actually accounts for the gap between the window and the physical
 * input ceiling. A separate output limit need not consume any input. */
export function contextCapacityPresentation(
  budget: {
    inputTokens: number | null;
    windowTokens: number | null;
    outputTokens: number | null;
    physicalInputTokens: number | null;
  },
  usedTokens: number | null,
) {
  const reservedTokens =
    budget.windowTokens !== null &&
    budget.physicalInputTokens !== null &&
    budget.outputTokens !== null &&
    budget.windowTokens - budget.physicalInputTokens === budget.outputTokens
      ? budget.outputTokens
      : 0;
  const totalTokens =
    budget.inputTokens === null ? null : budget.inputTokens + reservedTokens;
  const maxTotalTokens =
    budget.physicalInputTokens === null
      ? null
      : Math.min(
          budget.physicalInputTokens + reservedTokens,
          budget.windowTokens ?? Number.MAX_SAFE_INTEGER,
        );
  const inputRatio =
    usedTokens === null || !totalTokens ? null : usedTokens / totalTokens;
  const reservedRatio = totalTokens ? reservedTokens / totalTokens : 0;
  return {
    totalTokens,
    maxTotalTokens,
    reservedTokens,
    inputRatio,
    reservedRatio,
    usedArcRatio:
      inputRatio === null
        ? null
        : Math.min(inputRatio, Math.max(0, 1 - reservedRatio)),
    remainingTokens:
      usedTokens === null || budget.inputTokens === null
        ? null
        : Math.max(0, budget.inputTokens - usedTokens),
    overflowTokens:
      usedTokens === null || budget.inputTokens === null
        ? 0
        : Math.max(0, usedTokens - budget.inputTokens),
    highPressure:
      usedTokens !== null &&
      !!budget.inputTokens &&
      usedTokens / budget.inputTokens >= 0.875,
  };
}

export function requestedInputTokens(totalK: string, reserved: number) {
  return Math.round(Number(totalK) * 1024) - reserved;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function name(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}
function tokens(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function requestStamp(
  event: Record<string, unknown>,
  p: Record<string, unknown>,
) {
  const { timestamp: measuredAt, sequence } = event;
  const contextId = name(p.context_id),
    sessionId = name(p.session_id);
  const attemptId = name(p.attempt_id);
  if (
    !contextId ||
    !sessionId ||
    typeof measuredAt !== "string" ||
    !Number.isFinite(Date.parse(measuredAt)) ||
    (sequence !== undefined && (!tokens(sequence) || !sequence))
  )
    return null;
  return { contextId, sessionId, attemptId, measuredAt, sequence };
}

export function contextUsageFromEvent(raw: unknown): ContextUsage | null {
  const event = object(raw);
  const p = object(event?.payload);
  if (!event || !p) return null;
  const base = requestStamp(event, p);
  if (!base) return null;
  const { topic } = event;
  const declared = name(object(p.context_token_budget)?.model);
  if (topic === "runtime/model_usage") {
    const binding = object(p.model_binding);
    const physicalModel =
      name(binding?.physical_model) ??
      name(p.model) ??
      name(p.prompt_measurement_model);
    const model =
      name(binding?.requested_alias) ??
      name(p.requested_model) ??
      declared ??
      physicalModel;
    const inputTokens = object(p.usage)?.input_tokens;
    if (!base.attemptId || !model || !tokens(inputTokens)) return null;
    return {
      ...base,
      model,
      physicalModel: physicalModel ?? model,
      inputTokens,
      accuracy: "exact",
      providerReported: true,
      receiptOnly: true,
    };
  }
  if (topic !== "runtime/model_attempt_state") return null;
  const pressure = object(p.pressure);
  const physicalModel = name(pressure?.token_model);
  const accuracy = contextTokenAccuracies.find(
    (a) => a === pressure?.token_accuracy,
  );
  if (
    pressure?.token_scope !== "full-work-prompt" ||
    !physicalModel ||
    !accuracy ||
    !tokens(pressure.estimated_tokens)
  )
    return null;
  return {
    ...base,
    model: declared ?? physicalModel,
    physicalModel,
    inputTokens: pressure.estimated_tokens,
    accuracy,
  };
}

function newer(a: ContextUsage, b: ContextUsage) {
  return a.sequence && b.sequence && a.sequence !== b.sequence
    ? a.sequence > b.sequence
    : Date.parse(a.measuredAt) > Date.parse(b.measuredAt);
}

/** Select by request order, not by completion order. A slow earlier turn
 * cannot displace a newer input. A receipt can only settle its own attempt. */
export function latestContextUsage(
  values: readonly (ContextUsage | null | undefined)[],
  scope: Scope,
): ContextUsage | null {
  let request: ContextUsage | undefined;
  let receipt: ContextUsage | undefined;
  for (const value of values) {
    if (
      !value ||
      value.contextId !== scope.contextId ||
      value.sessionId !== scope.sessionId ||
      (value.model !== scope.model && value.physicalModel !== scope.model)
    )
      continue;
    if (value.receiptOnly) {
      if (!receipt || newer(value, receipt)) receipt = value;
    } else if (!request || newer(value, request)) request = value;
  }
  if (!request) return receipt ?? null;
  if (!request.attemptId || request.providerReported) return request;
  const settled = values.find(
    (v) =>
      v?.providerReported &&
      v.attemptId === request.attemptId &&
      v.contextId === scope.contextId &&
      v.sessionId === scope.sessionId &&
      (v.model === request.model ||
        (v.model === v.physicalModel &&
          v.physicalModel === request.physicalModel)),
  );
  return settled
    ? {
        ...request,
        inputTokens: settled.inputTokens,
        accuracy: "exact",
        physicalModel: settled.physicalModel,
        providerReported: true,
      }
    : request;
}

export const contextUsagePageSize = 32;
export function attemptMeasurementsPath(contextId: string, sessionId: string) {
  const query = new URLSearchParams({
    session_id: sessionId,
    topic: "runtime/model_attempt_state",
    limit: String(contextUsagePageSize),
  });
  return `/api/admin/contexts/${encodeURIComponent(contextId)}/events?${query}`;
}

export function usageRecordsPath(
  contextId: string,
  sessionId: string,
  limit = contextUsagePageSize,
) {
  return `/api/admin/contexts/${encodeURIComponent(contextId)}/model-usage?session_id=${encodeURIComponent(sessionId)}&limit=${limit}`;
}

function attemptKey(
  value: Pick<ContextUsage, "contextId" | "sessionId" | "attemptId">,
) {
  return JSON.stringify([value.contextId, value.sessionId, value.attemptId]);
}

/** The history page and the existing authorized stream feed the same reducer.
 * Retain one ordered request per model and a bounded set of early receipts. */
export class ContextUsageProjection {
  private readonly latest = new Map<string, ContextUsage>();
  private readonly receipts = new Map<string, ContextUsage>();
  private readonly unmeasured = new Map<
    string,
    NonNullable<ReturnType<typeof requestStamp>>
  >();

  observe(raw: unknown) {
    let usage = contextUsageFromEvent(raw);
    // The local counter can be unavailable. Keep only request order in that
    // case, so an exact receipt still supersedes an older measured request.
    if (!usage) {
      const event = object(raw);
      const p = object(event?.payload);
      if (
        !event ||
        event.topic !== "runtime/model_attempt_state" ||
        p?.state !== "queued"
      )
        return false;
      const stamp = requestStamp(event, p);
      if (!stamp?.attemptId) return false;
      const id = attemptKey(stamp);
      this.unmeasured.set(id, stamp);
      if (this.unmeasured.size > contextUsagePageSize)
        this.unmeasured.delete(this.unmeasured.keys().next().value!);
      usage = this.receipts.get(id) ?? null;
      if (!usage) return false;
    }
    const key = JSON.stringify([usage.contextId, usage.sessionId, usage.model]);
    const id = attemptKey(usage);
    if (usage.receiptOnly) {
      this.receipts.set(id, usage);
      if (this.receipts.size > contextUsagePageSize)
        this.receipts.delete(this.receipts.keys().next().value!);
      const stamp = this.unmeasured.get(id);
      if (stamp) usage = { ...usage, ...stamp, receiptOnly: false };
    }
    const previous = this.latest.get(key);
    const next = latestContextUsage(
      [previous, usage, this.receipts.get(id)],
      usage,
    );
    if (!next || previous === next) return false;
    this.latest.delete(key);
    this.latest.set(key, next);
    if (this.latest.size > 256)
      this.latest.delete(this.latest.keys().next().value!);
    return true;
  }

  values() {
    return [...this.latest.values()];
  }
}

export function contextUsageSnapshot(
  events: readonly unknown[],
  records: readonly unknown[],
) {
  const projection = new ContextUsageProjection();
  for (const event of events) projection.observe(event);
  for (const row of records.slice(0, contextUsagePageSize)) {
    const record = object(row);
    if (record)
      projection.observe({
        topic: "runtime/model_usage",
        timestamp: record.timestamp,
        sequence: record.sequence ?? undefined,
        payload: record,
      });
  }
  return projection.values();
}
