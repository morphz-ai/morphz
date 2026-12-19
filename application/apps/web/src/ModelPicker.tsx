import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, Brain } from "lucide-react";
import {
  applicationCall,
  applicationIdentity,
} from "./application-transport.js";
import { modelCatalogCache } from "./cache/workspace-caches.js";
import { composerSettingsSummary } from "./composer-settings-summary.js";
import { ComposerReasoningControl } from "./ComposerReasoningControl.js";
import {
  modelCatalogSchema,
  modelLabel,
  reasoningLabels,
  reasoningLevels,
  resolveReasoningEffort,
  type ModelCatalog,
  type ReasoningEffort,
} from "../../../packages/core/src/inference.js";
import { Button, Select } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export function ModelPicker({
  value = "",
  onChange,
  disabled = false,
  label,
  description,
  compact = false,
  menu = false,
  current,
  inheritedModel,
  runtimeConnected = true,
  onConfigureModels,
  onOpenConnection,
  reasoning,
  onSummaryChange,
}: {
  value?: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  label?: string;
  description?: string;
  compact?: boolean;
  /** Inline rows for the composer popover, not a second settings form. */
  menu?: boolean;
  current?: string;
  inheritedModel?: string;
  runtimeConnected?: boolean;
  onConfigureModels?: () => void;
  onOpenConnection?: () => void;
  reasoning?: {
    value?: ReasoningEffort;
    inherit?: boolean;
    inherited?: ReasoningEffort;
    onChange(value?: ReasoningEffort): void;
    label?: string;
  };
  onSummaryChange?: (
    summary: ReturnType<typeof composerSettingsSummary>,
  ) => void;
}) {
  useLocale();
  const effectiveLabel = label ?? t("common.modelPicker.defaultLabel");
  const isDefaultInputLabel =
    !label ||
    label === "本次输入模型" ||
    label === t("common.modelPicker.defaultLabel");
  const cacheKey = `${applicationIdentity()}:models`;
  const [catalog, setCatalog] = useState<ModelCatalog | null>(() => {
    if (disabled) return null;
    const hit = modelCatalogCache.get(cacheKey);
    return (hit as ModelCatalog | undefined) ?? null;
  });
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const picker = useRef<HTMLDivElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const refresh = () => {
      modelCatalogCache.delete(cacheKey);
      retry((value) => value + 1);
    };
    window.addEventListener("morphz:models-changed", refresh);
    return () => window.removeEventListener("morphz:models-changed", refresh);
  }, [cacheKey]);
  useEffect(() => {
    if (disabled) return;
    const hit = modelCatalogCache.get(cacheKey) as ModelCatalog | undefined;
    if (hit && attempt === 0) {
      setCatalog(hit);
      setError("");
      return;
    }
    const controller = new AbortController();
    setError("");
    if (!hit) setCatalog(null);
    void applicationCall("models", undefined, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        const parsed = modelCatalogSchema.parse(data);
        modelCatalogCache.set(cacheKey, parsed);
        setCatalog(parsed);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [attempt, disabled, cacheKey]);
  useLayoutEffect(() => {
    // Retry removes its own button while loading. Keep focus inside this
    // stable control so an unpinned composer does not collapse; never steal
    // focus if the user has moved elsewhere while the request was pending.
    if (document.activeElement !== picker.current) return;
    if (error) retryButton.current?.focus({ preventScroll: true });
    else if (catalog && !disabled)
      select.current?.focus({ preventScroll: true });
  }, [catalog, error, disabled]);
  const hasOptions = (catalog?.options.length ?? 0) > 0;
  const catalogCurrent = inheritedModel || catalog?.current.trim() || "";
  const hasValidDefault = Boolean(
    catalog
      ? catalogCurrent && catalog.options.some((m) => m.id === catalogCurrent)
      : current?.trim(),
  );
  const noModelsConfigured =
    !value &&
    ((catalog !== null && !hasOptions) ||
      (!runtimeConnected && !current?.trim() && !hasOptions));
  const missingDefaultOnly =
    !value && catalog !== null && hasOptions && !hasValidDefault;
  const selected = catalog?.options.find(
    (m) => m.id === (value || (hasValidDefault ? catalogCurrent : "")),
  );
  const levels = catalog ? reasoningLevels(catalog, value || catalogCurrent) : [];
  const invalidEffort =
    !menu && !!reasoning?.value && !!catalog && !levels.includes(reasoning.value);
  const resolvedEffort = reasoning?.inherit
    ? reasoning.value
    : catalog?.reasoning
    ? resolveReasoningEffort(levels, reasoning?.value)
    : undefined;
  const defaultName = hasValidDefault
    ? catalog?.options.find((m) => m.id === catalogCurrent)
    : undefined;
  const defaultLabel = defaultName
    ? modelLabel(defaultName)
    : hasValidDefault
      ? catalog?.current || current || t("common.modelPicker.unconfigured")
      : t("common.modelPicker.unconfigured");
  const defaultMenuLabel =
    defaultName?.physical_models?.join(" / ") ||
    defaultName?.label ||
    defaultLabel;
  const reasoningTitle = disabled
    ? t("common.modelPicker.reasoningDisabled")
    : error
      ? t("common.modelPicker.reasoningError")
      : !catalog
        ? t("common.modelPicker.reasoningLoading")
        : !catalog.reasoning
          ? t("common.modelPicker.reasoningUnsupported")
          : description
            ? description
            : reasoning?.label
              ? t("common.modelPicker.reasoningTaskHint")
              : menu
                ? t("common.modelPicker.reasoningMenuHint")
                : t("common.modelPicker.reasoningNextHint");
  useEffect(() => {
    onSummaryChange?.(
      composerSettingsSummary({
        model: value || inheritedModel,
        current,
        reasoning: reasoning?.value ?? reasoning?.inherited,
        inherit: reasoning?.inherit,
        catalog,
      }),
    );
  }, [catalog, value, current, inheritedModel, reasoning?.value, reasoning?.inherited, reasoning?.inherit, onSummaryChange]);
  // A failed request is unknown, not evidence of an empty model catalog.
  // Keep the error and retry reachable even when the connection also drops.
  const showUnconfiguredGuide = menu && !error && noModelsConfigured;
  const modelControl = showUnconfiguredGuide ? (
    <div
      ref={picker}
      tabIndex={-1}
      className="model-picker model-picker-menu model-picker-unconfigured"
      role="status"
    >
      <div className="model-picker-unconfigured-title">
        <AlertCircle aria-hidden="true" />
        <strong>
          {!runtimeConnected
            ? t("common.modelPicker.disconnectedTitle")
            : t("common.modelPicker.unconfiguredTitle")}
        </strong>
      </div>
      <p className="model-picker-unconfigured-desc">
        {!runtimeConnected
          ? t("common.modelPicker.disconnectedDesc")
          : onConfigureModels
            ? t("common.modelPicker.unconfiguredConfigureDesc")
            : t("common.modelPicker.unconfiguredAdminDesc")}
      </p>
      {runtimeConnected && onConfigureModels && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="model-picker-configure-action"
          onClick={onConfigureModels}
        >
          {t("common.modelPicker.configureModels")}
        </Button>
      )}
      {!runtimeConnected && onOpenConnection && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="model-picker-configure-action"
          onClick={onOpenConnection}
        >
          {t("common.modelPicker.connectionDetails")}
        </Button>
      )}
    </div>
  ) : (
    <div
      ref={picker}
      tabIndex={-1}
      className={`model-picker${compact ? " model-picker-compact" : ""}${menu ? " model-picker-menu" : ""}`}
    >
      <label className={menu ? "composer-model-selector" : undefined}>
        {menu ? (
          <span>{t("common.modelPicker.model")}</span>
        ) : (
          !compact && effectiveLabel
        )}
        <Select
          unstyled
          ref={select}
          aria-label={effectiveLabel}
          title={
            compact || menu
              ? t("common.modelPicker.selectTitle", {
                  model: selected ? modelLabel(selected) : value || defaultLabel,
                  mode: value
                    ? t("common.modelPicker.explicit")
                    : hasValidDefault
                      ? t("common.modelPicker.followDefault")
                      : t("common.modelPicker.notConfiguredYet"),
                  desc:
                    description ??
                    (menu
                      ? t("common.modelPicker.menuDescFallback")
                      : t("common.modelPicker.compactDescFallback")),
                })
              : undefined
          }
          value={value}
          disabled={disabled || !runtimeConnected || !catalog}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">
            {menu
              ? missingDefaultOnly
                ? t("common.modelPicker.noDefaultModel")
                : t("common.modelPicker.defaultOption", {
                    name: defaultMenuLabel,
                  })
              : compact
                ? hasValidDefault || catalog === null
                  ? t("common.modelPicker.defaultOption", {
                      name: defaultLabel,
                    })
                  : t("common.modelPicker.unconfigured")
                : catalog !== null && !hasValidDefault
                  ? t("common.modelPicker.noDefaultModel")
                  : catalog?.current
                    ? t("common.modelPicker.autoSelectWithCurrent", {
                        current: catalog.current,
                      })
                    : t("common.modelPicker.autoSelect")}
          </option>
          {value && !catalog?.options.some((m) => m.id === value) && (
            <option value={value}>
              {t("common.modelPicker.pendingConfirm", { value })}
            </option>
          )}
          {catalog?.options.map((m) => (
            <option key={m.id} value={m.id}>
              {modelLabel(m)}
            </option>
          ))}
        </Select>
      </label>
      {menu && missingDefaultOnly && (
        <small className="model-picker-default-hint">
          <span>{t("common.modelPicker.noDefaultHint")}</span>
          {onConfigureModels && (
            <Button
              unstyled
              type="button"
              className="model-picker-inline-action"
              onClick={onConfigureModels}
            >
              {t("common.modelPicker.goSetDefault")}
            </Button>
          )}
        </small>
      )}
      {error && (
        <small role="alert">
          {t("common.modelPicker.listUnavailable")}
          <Button
            unstyled
            ref={retryButton}
            onClick={() => {
              picker.current?.focus({ preventScroll: true });
              retry(attempt + 1);
            }}
            title={error}
          >
            {t("common.modelPicker.retry")}
          </Button>
        </small>
      )}
      {!compact && !error && !catalog && !disabled && (
        <small>{t("common.modelPicker.loadingModels")}</small>
      )}
      {!compact && !menu && catalog !== null && !hasOptions && !value && (
        <small>{t("common.modelPicker.emptyHint")}</small>
      )}
      {!compact && !menu && (
        <small>
          {isDefaultInputLabel
            ? t("common.modelPicker.hintDefaultInput")
            : t("common.modelPicker.hintTaskExecution")}
        </small>
      )}
    </div>
  );
  return (
    <>
      {modelControl}
      {reasoning && menu && !showUnconfiguredGuide && (
        <ComposerReasoningControl
          value={resolvedEffort}
          inherit={reasoning.inherit}
          inherited={reasoning.inherited ?? catalog?.reasoning?.current ?? undefined}
          onChange={reasoning.onChange}
          levels={levels}
          model={
            selected?.physical_models?.join(" / ") ||
            selected?.label ||
            value ||
            defaultMenuLabel
          }
          label={reasoning.label}
          title={reasoningTitle}
          disabled={disabled || !runtimeConnected || !catalog?.reasoning}
        />
      )}
      {reasoning && !menu && (
        <label
          className={`composer-reasoning${menu ? " composer-setting-row" : ""}`}
          title={reasoningTitle}
        >
          <Brain aria-hidden="true" />
          {menu ? (
            <span>{t("common.modelPicker.reasoning")}</span>
          ) : (
            !compact && reasoning.label && <span>{reasoning.label}</span>
          )}
          <Select
            unstyled
            aria-label={
              reasoning.label ?? t("common.modelPicker.reasoningAriaLabel")
            }
            value={reasoning.value ?? ""}
            disabled={
              disabled ||
              !runtimeConnected ||
              !catalog?.reasoning ||
              (levels.length === 0 && !reasoning.value)
            }
            onChange={(event) =>
              reasoning.onChange(
                (event.target.value || undefined) as
                  ReasoningEffort | undefined,
              )
            }
          >
            <option value="">{t("common.modelPicker.reasoningDefault")}</option>
            {invalidEffort && (
              <option value={reasoning.value}>
                {t("common.modelPicker.reasoningNotSupported", {
                  label: reasoningLabels[reasoning.value!],
                })}
              </option>
            )}
            {levels.map((level) => (
              <option key={level} value={level}>
                {reasoningLabels[level]}
              </option>
            ))}
          </Select>
          {invalidEffort && (
            <small role="alert">{t("common.modelPicker.reasoningInvalid")}</small>
          )}
        </label>
      )}
    </>
  );
}
