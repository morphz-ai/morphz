import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { requestedInputTokens } from "../../../packages/core/src/context-usage.js";
import {
  contextCapacityPresentation,
  formatContextCapacity,
  latestContextUsage,
  sessionContextBudgetSnapshotSchema,
  type SessionContextBudgetSnapshot,
  type SessionContextUsage,
} from "../../../packages/core/src/session-context-budget.js";
import type { SessionEvaluationScope } from "../../../packages/core/src/session-evaluation.js";
import {
  applicationCall,
  applicationIdentity,
} from "./application-transport.js";
import { composerPopoverCache } from "./cache/workspace-caches.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { cn } from "./lib/utils.js";
import { Button, Input, Slider } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export function ComposerContextCapacity({
  scope,
  model,
  identityGeneration,
  policyFingerprint,
  online,
  liveUsages = [],
}: {
  scope?: SessionEvaluationScope;
  model?: string | null;
  identityGeneration: string;
  policyFingerprint?: string | null;
  online: boolean;
  liveUsages?: SessionContextUsage[];
}) {
  useLocale();
  const identity = applicationIdentity();
  const valueId = useId();
  const key = JSON.stringify([
    identity,
    identityGeneration,
    scope,
    policyFingerprint,
  ]);
  const selectedModelRef = useRef(model ?? null);
  selectedModelRef.current = model ?? null;
  const current = useRef({ key, mounted: true });
  current.current.key = key;
  const [retry, setRetry] = useState(0);
  const cacheKey = `budget:${key}`;
  const [state, setState] = useState<{
    key: string;
    value?: SessionContextBudgetSnapshot;
    loading: boolean;
    error?: string;
  }>(() => {
    const cached = composerPopoverCache.get(cacheKey) as
      SessionContextBudgetSnapshot | undefined;
    return { key, value: cached, loading: !cached };
  });
  const [edit, setEdit] = useState<{
    key: string;
    automatic: boolean;
    kilo: string;
  }>();
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  const [writeFailure, setWriteFailure] = useState<{
    key: string;
    message: string;
  }>();
  useEffect(() => {
    current.current.mounted = true;
    return () => {
      current.current.mounted = false;
    };
  }, []);
  useEffect(() => {
    if (!scope || !online) return;
    const cached = composerPopoverCache.get(cacheKey) as
      SessionContextBudgetSnapshot | undefined;
    // Cached receipts can paint immediately. Opening the scope again or
    // reconnecting must still close any gap in the live stream.
    const controller = new AbortController(),
      expected = key;
    setState((previous) => ({
      key: expected,
      value: previous.key === expected ? previous.value : cached,
      loading: !cached,
    }));
    void applicationCall(
      "session-context-budget.read",
      {
        ...scope,
        ...(selectedModelRef.current
          ? { model: selectedModelRef.current }
          : {}),
      },
      {
        identityGeneration,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      },
    )
      .then((raw) => {
        if (controller.signal.aborted || current.current.key !== expected)
          return;
        const value = sessionContextBudgetSnapshotSchema.parse(raw);
        if (
          value.scope.projectId !== scope.projectId ||
          value.scope.conversationId !== scope.conversationId
        )
          throw new Error(t("conversation.capacity.switched"));
        composerPopoverCache.set(cacheKey, value);
        setState({ key: expected, value, loading: false });
        setWriteFailure(undefined);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && current.current.key === expected)
          setState((previous) => ({
            ...previous,
            key: expected,
            loading: false,
            error:
              error instanceof Error
                ? error.message
                : t("conversation.capacity.readError"),
          }));
      });
    return () => controller.abort();
    // This display never gates typing or input admission. Reads are keyed to
    // scope/model or an explicit gesture; streamed tokens do not trigger reads.
  }, [key, online, retry]);
  const refresh = useCallback(() => {
    setEdit(undefined);
    setRetry((value) => value + 1);
  }, []);
  const onOpenChange = useCallback(
    (open: boolean) => {
      setEdit(undefined);
      if (open && online) refresh();
    },
    [online, refresh],
  );
  const actual = state.key === key ? state.value : undefined;
  const loading = online && (state.key !== key || state.loading);
  const inputTokens = actual?.inputTokens;
  const usage =
    actual?.contextId && actual.runtimeSessionId && actual.model
      ? latestContextUsage([actual.usage, ...liveUsages], {
          contextId: actual.contextId,
          sessionId: actual.runtimeSessionId,
          model: actual.model,
        })
      : null;
  const capacity = contextCapacityPresentation(
    actual ?? {
      inputTokens: null,
      windowTokens: null,
      outputTokens: null,
      physicalInputTokens: null,
    },
    usage?.inputTokens ?? null,
  );
  const amount = capacity.totalTokens
    ? formatContextCapacity(capacity.totalTokens)
    : null;
  const ratio = capacity.inputRatio;
  const percent = ratio === null ? null : Math.round(ratio * 100);
  const estimated = usage?.accuracy !== "exact";
  const hasReserve = capacity.reservedRatio > 0;
  const editKey = JSON.stringify([key, actual?.revision, actual?.model]);
  const draft =
    edit?.key === editKey
      ? edit
      : {
          key: editKey,
          automatic: actual?.requestedTokens === null,
          kilo: String((capacity.totalTokens ?? 0) / 1024),
        };
  const requested = draft.automatic
    ? null
    : requestedInputTokens(draft.kilo, capacity.reservedTokens);
  const maxTokens = capacity.maxTotalTokens ?? 0;
  const rangeMax = maxTokens / 1024;
  const rangeMin = Math.min(
    rangeMax,
    Math.floor(capacity.reservedTokens / 1024) + 1,
  );
  const rangeValue = draft.automatic
    ? (capacity.totalTokens ?? 0) / 1024
    : Number(draft.kilo) || rangeMin;
  const rangeProgress = Math.min(
    100,
    Math.max(0, ((rangeValue - rangeMin) / (rangeMax - rangeMin || 1)) * 100),
  );
  const valid =
    draft.automatic ||
    (!!draft.kilo.trim() &&
      requested !== null &&
      Number.isSafeInteger(requested) &&
      requested > 0 &&
      requested <= (actual?.physicalInputTokens ?? 0) &&
      requested + capacity.reservedTokens <= maxTokens);
  const dirty =
    edit?.key === editKey && !!actual && requested !== actual.requestedTokens;
  const blocked = writeFailure?.key === key;
  const editable =
    !!actual?.canUpdate && online && !loading && !saving && !blocked;
  const change = (kilo: string) =>
    setEdit({ key: editKey, automatic: false, kilo });
  async function apply() {
    if (
      !scope ||
      !actual ||
      !editable ||
      !valid ||
      !dirty ||
      actual.revision === null ||
      !actual.model ||
      writing.current
    )
      return;
    writing.current = true;
    setSaving(true);
    const expected = key;
    try {
      const result = sessionContextBudgetSnapshotSchema.parse(
        await applicationCall(
          "session-context-budget.update",
          {
            ...scope,
            requestedTokens: requested,
            expectedRevision: actual.revision,
            expectedModel: actual.model,
            ...(selectedModelRef.current
              ? { model: selectedModelRef.current }
              : {}),
          },
          { identityGeneration, signal: AbortSignal.timeout(15000) },
        ),
      );
      if (!current.current.mounted || current.current.key !== expected) return;
      if (
        result.scope.projectId !== scope.projectId ||
        result.scope.conversationId !== scope.conversationId
      )
        throw new Error(t("conversation.capacity.switched"));
      if (
        contextCapacityPresentation(result, null).reservedTokens !==
          capacity.reservedTokens ||
        (requested !== null && result.inputTokens !== requested)
      )
        throw new Error(t("conversation.capacity.changed"));
      composerPopoverCache.set(cacheKey, result);
      setState({ key: expected, value: result, loading: false });
      setEdit(undefined);
      setWriteFailure(undefined);
    } catch (error) {
      if (current.current.mounted && current.current.key === expected)
        setWriteFailure({
          key: expected,
          message:
            error instanceof Error
              ? error.message
              : t("conversation.capacity.saveUnconfirmed"),
        });
    } finally {
      writing.current = false;
      if (current.current.mounted) setSaving(false);
    }
  }
  if (!scope) return null;
  const description =
    usage && inputTokens
      ? t("conversation.capacity.usedSummary", {
          approx: estimated ? t("conversation.capacity.approx") : "",
          used: formatContextCapacity(usage.inputTokens),
          total: amount ?? "",
          percent: percent ?? "",
          reserved: hasReserve
            ? t("conversation.capacity.reservedSuffix", {
                reserved: formatContextCapacity(capacity.reservedTokens),
              })
            : "",
        })
      : t("conversation.capacity.view");
  return (
    <ComposerOptions
      label={t("conversation.capacity.label")}
      menuLabel={t("conversation.capacity.label")}
      description={description}
      triggerTitle={t("conversation.capacity.label")}
      initialFocus="panel"
      triggerClassName="composer-capacity-trigger"
      menuClassName="composer-capacity-menu"
      options={[]}
      onOpenChange={onOpenChange}
      triggerIcon={
        <svg
          className="composer-capacity-ring"
          data-pressure={capacity.overflowTokens > 0 ? "over" : undefined}
          viewBox="0 0 20 20"
          aria-hidden="true"
        >
          <g transform="rotate(-90 10 10)">
            <circle className="capacity-ring-track" cx="10" cy="10" r="7.5" />
            {hasReserve && (
              <circle
                className="capacity-ring-reserved"
                cx="10"
                cy="10"
                r="7.5"
                pathLength="100"
                strokeDasharray={`${capacity.reservedRatio * 100} 100`}
              />
            )}
            {capacity.usedArcRatio !== null && capacity.usedArcRatio > 0 && (
              <circle
                className="capacity-ring-fill"
                cx="10"
                cy="10"
                r="7.5"
                pathLength="100"
                strokeDasharray={`${capacity.usedArcRatio * 100} 100`}
                strokeDashoffset={-capacity.reservedRatio * 100}
              />
            )}
          </g>
        </svg>
      }
      content={() => (
        <div
          className="composer-capacity-details"
          onKeyDown={(event) => {
            if (event.key !== "Escape") {
              event.stopPropagation();
              if (
                event.key === "Enter" &&
                event.target instanceof HTMLInputElement
              ) {
                event.preventDefault();
                void apply();
              }
            }
          }}
        >
          <div className="composer-capacity-heading">
            <span>
              {t("conversation.capacity.heading")}
              {!online && actual ? t("conversation.capacity.offlineSuffix") : ""}
            </span>
            <span className="composer-capacity-percent">
              {percent === null
                ? t("conversation.capacity.noUsage")
                : (estimated ? "≈ " : "") + percent + "%"}
            </span>
          </div>
          <div className="composer-capacity-usage">
            <strong>
              {usage && estimated && (
                <small className="composer-capacity-estimate">≈</small>
              )}
              {usage ? formatContextCapacity(usage.inputTokens) : "—"}
            </strong>
            <span>/ {amount ?? "—"}</span>
          </div>
          <div
            className="composer-capacity-bar"
            role="progressbar"
            aria-label={t("conversation.capacity.usedBarLabel")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={
              percent === null ? undefined : Math.min(percent, 100)
            }
            aria-valuetext={
              usage ? description : t("conversation.capacity.noUsage")
            }
            data-pressure={capacity.overflowTokens > 0 ? "over" : undefined}
          >
            {hasReserve && (
              <span
                className="capacity-bar-reserved"
                style={{ width: capacity.reservedRatio * 100 + "%" }}
              />
            )}
            <span
              className="capacity-bar-used"
              style={{
                width:
                  (capacity.usedArcRatio === null
                    ? 0
                    : Math.max(0, capacity.usedArcRatio * 100)) + "%",
              }}
            />
          </div>
          {(hasReserve || usage) && (
            <div className="composer-capacity-legend">
              {hasReserve && (
                <span>
                  <i className="capacity-key-reserved" />
                  {t("conversation.capacity.reservedLegend", {
                    reserved: formatContextCapacity(capacity.reservedTokens),
                  })}
                </span>
              )}
              {usage && (
                <span>
                  <i className="capacity-key-used" />
                  {t("conversation.capacity.usedLegend")}
                </span>
              )}
              {capacity.remainingTokens !== null && (
                <span>
                  <i className="capacity-key-free" />
                  {t("conversation.capacity.remainingLegend", {
                    remaining: formatContextCapacity(capacity.remainingTokens),
                  })}
                </span>
              )}
            </div>
          )}
          {capacity.overflowTokens > 0 && (
            <p className="composer-capacity-overflow">
              {t("conversation.capacity.overflow")}
              {formatContextCapacity(capacity.overflowTokens)}
            </p>
          )}
          {actual?.source === "runtime" && (
            <section
              className="composer-capacity-editor"
              aria-busy={loading || saving}
            >
              <div className="composer-capacity-setting-title">
                <label htmlFor={valueId}>{t("conversation.capacity.maxLabel")}</label>
                <Button
                  variant="ghost"
                  size="xs"
                  className={cn(
                    "composer-capacity-auto",
                    draft.automatic &&
                      "bg-brand-soft text-brand-strong font-semibold",
                  )}
                  aria-pressed={draft.automatic}
                  disabled={!editable}
                  onClick={() =>
                    setEdit({
                      key: editKey,
                      automatic: true,
                      kilo: String(maxTokens / 1024),
                    })
                  }
                >
                  {t("conversation.capacity.auto")}
                </Button>
              </div>
              <div className="composer-capacity-input-row">
                <Slider
                  unstyled
                  aria-label={t("conversation.capacity.sliderLabel")}
                  aria-valuetext={`${rangeValue}K`}
                  title={t("conversation.capacity.maxTitle", {
                    max: formatContextCapacity(maxTokens),
                  })}
                  min={rangeMin}
                  max={Math.max(1, rangeMax)}
                  value={rangeValue}
                  disabled={!editable}
                  style={
                    {
                      "--capacity-range-progress": `${rangeProgress}%`,
                    } as CSSProperties
                  }
                  onChange={(event) => change(event.target.value)}
                />
                <span className="composer-capacity-number">
                  <Input
                    unstyled
                    id={valueId}
                    aria-label={t("conversation.capacity.inputLabel")}
                    type="number"
                    inputMode="decimal"
                    min={(capacity.reservedTokens + 1) / 1024}
                    step="any"
                    max={maxTokens / 1024}
                    value={draft.kilo}
                    disabled={!editable}
                    onChange={(event) => change(event.target.value)}
                  />
                  <span>K</span>
                </span>
                {blocked || state.error ? (
                  <Button
                    variant="link"
                    className="text-button"
                    onClick={refresh}
                    disabled={!online || saving}
                  >
                    {t("conversation.capacity.refresh")}
                  </Button>
                ) : actual.canUpdate ? (
                  <Button
                    variant="primary"
                    size="sm"
                    className="composer-capacity-apply"
                    disabled={!editable || !valid || !dirty}
                    onClick={() => void apply()}
                  >
                    {saving
                      ? t("conversation.capacity.applying")
                      : t("conversation.capacity.apply")}
                  </Button>
                ) : (
                  <span className="composer-capacity-readonly">
                    {t("conversation.capacity.readonly")}
                  </span>
                )}
              </div>
              {!draft.automatic && !valid && !(blocked || state.error) && (
                <p className="composer-capacity-hint" aria-live="polite">
                  {requested !== null && requested > 0
                    ? t("conversation.capacity.errorMax", {
                        max: formatContextCapacity(maxTokens),
                      })
                    : hasReserve
                      ? t("conversation.capacity.errorAboveReserved", {
                          reserved: formatContextCapacity(capacity.reservedTokens),
                        })
                      : t("conversation.capacity.errorPositive")}
                </p>
              )}
              {(blocked || state.error) && (
                <p className="composer-capacity-error" role="alert">
                  {blocked ? writeFailure.message : state.error}
                </p>
              )}
            </section>
          )}
          {actual?.source === "not_started" && (
            <p>{t("conversation.capacity.notStarted")}</p>
          )}
          {!actual && (
            <p>
              {!online
                ? t("conversation.capacity.offlineHint")
                : state.key === key && state.error
                  ? t("conversation.capacity.unavailableHint")
                  : t("conversation.capacity.loading")}
            </p>
          )}
          {!actual && state.key === key && state.error && online && (
            <Button variant="link" className="text-button" onClick={refresh}>
              {t("conversation.capacity.refresh")}
            </Button>
          )}
        </div>
      )}
    />
  );
}
