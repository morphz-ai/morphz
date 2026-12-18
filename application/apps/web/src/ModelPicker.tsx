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

export function ModelPicker({
  value = "",
  onChange,
  disabled = false,
  label = "本次输入模型",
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
      ? catalog?.current || current || "未配置模型"
      : "未配置模型";
  const defaultMenuLabel =
    defaultName?.physical_models?.join(" / ") ||
    defaultName?.label ||
    defaultLabel;
  const reasoningTitle = disabled
    ? "连接智能体后可设置思考强度。"
    : error
      ? "暂时无法读取模型设置，请重试。"
      : !catalog
        ? "正在读取模型设置…"
        : !catalog.reasoning
          ? "当前运行服务不支持思考强度设置。"
          : description
            ? description
            : reasoning?.label
              ? "用于这件事项的后续执行，不改变其他事项；档位按所选模型能力提供。"
              : menu
                ? "用于后续新输入，不改变已提交工作；档位按所选模型能力提供。"
                : "仅用于下一次发送；实际支持以所选模型为准。";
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
        <strong>{!runtimeConnected ? "尚未连接智能体" : "尚未配置模型"}</strong>
      </div>
      <p className="model-picker-unconfigured-desc">
        {!runtimeConnected
          ? "连接智能体并配置模型后，即可开始对话。"
          : onConfigureModels
            ? "请先添加模型连接或登录模型账号，配置完成后即可开始对话。"
            : "当前工作空间尚未配置模型，请联系工作空间管理员完成配置。"}
      </p>
      {runtimeConnected && onConfigureModels && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="model-picker-configure-action"
          onClick={onConfigureModels}
        >
          配置模型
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
          连接详情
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
        {menu ? <span>模型</span> : !compact && label}
        <Select
          unstyled
          ref={select}
          aria-label={label}
          title={
            compact || menu
              ? `${selected ? modelLabel(selected) : value || defaultLabel} · ${value ? "明确指定" : hasValidDefault ? "跟随默认" : "尚未配置"}，${description ?? (menu ? "用于后续新输入，不改变已提交工作" : "仅用于下一次发送")}`
              : undefined
          }
          value={value}
          disabled={disabled || !runtimeConnected || !catalog}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">
            {menu
              ? missingDefaultOnly
                ? "未设置默认模型"
                : `默认 · ${defaultMenuLabel}`
              : compact
                ? hasValidDefault || catalog === null
                  ? `默认 · ${defaultLabel}`
                  : "未配置模型"
                : catalog !== null && !hasValidDefault
                  ? "未配置默认模型"
                  : `自动选择${catalog?.current ? " · " + catalog.current : ""}`}
          </option>
          {value && !catalog?.options.some((m) => m.id === value) && (
            <option value={value}>{value} · 待确认</option>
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
          <span>尚未设置默认模型</span>
          {onConfigureModels && (
            <Button
              unstyled
              type="button"
              className="model-picker-inline-action"
              onClick={onConfigureModels}
            >
              去设置默认模型
            </Button>
          )}
        </small>
      )}
      {error && (
        <small role="alert">
          模型列表暂不可用。
          <Button
            unstyled
            ref={retryButton}
            onClick={() => {
              picker.current?.focus({ preventScroll: true });
              retry(attempt + 1);
            }}
            title={error}
          >
            重试
          </Button>
        </small>
      )}
      {!compact && !error && !catalog && !disabled && (
        <small>读取可用模型…</small>
      )}
      {!compact && !menu && catalog !== null && !hasOptions && !value && (
        <small>尚未配置可用模型，请先在设置中配置模型。</small>
      )}
      {!compact && !menu && (
        <small>
          {label === "本次输入模型"
            ? "仅用于下一次发送，不改变其他工作。"
            : "用于这件事项的后续执行，不切换正在运行的模型。"}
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
            <span>推理</span>
          ) : (
            !compact && reasoning.label && <span>{reasoning.label}</span>
          )}
          <Select
            unstyled
            aria-label={reasoning.label ?? "本次输入推理强度"}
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
            <option value="">默认</option>
            {invalidEffort && (
              <option value={reasoning.value}>
                {reasoningLabels[reasoning.value!]} · 不支持
              </option>
            )}
            {levels.map((level) => (
              <option key={level} value={level}>
                {reasoningLabels[level]}
              </option>
            ))}
          </Select>
          {invalidEffort && <small role="alert">请重新选择推理强度</small>}
        </label>
      )}
    </>
  );
}
