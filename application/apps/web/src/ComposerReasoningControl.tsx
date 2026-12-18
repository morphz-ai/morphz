import { useId, type CSSProperties } from "react";
import { Radio } from "./components/ui/index.js";
import {
  reasoningDisplayLabels,
  reasoningEffortSchema,
  reasoningLabels,
  resolveReasoningEffort,
  type ReasoningEffort,
} from "../../../packages/core/src/inference.js";

/** In session mode, an unset level follows Runtime, not the picker's fallback. */
export function ComposerReasoningControl({
  value,
  inherit,
  inherited,
  levels,
  model,
  label = "本次输入推理强度",
  title,
  disabled = false,
  onChange,
}: {
  value?: ReasoningEffort;
  inherit?: boolean;
  inherited?: ReasoningEffort;
  levels: ReasoningEffort[];
  model: string;
  label?: string;
  title: string;
  disabled?: boolean;
  onChange(value?: ReasoningEffort): void;
}) {
  const id = useId();
  const stops = reasoningEffortSchema.options.filter((level) =>
    levels.includes(level),
  );
  const activeLevel = inherit ? value : resolveReasoningEffort(stops, value);
  const activeIndex = activeLevel ? stops.indexOf(activeLevel) : -1;
  const caption = activeLevel ? reasoningDisplayLabels[activeLevel]
    : inherit && stops.length ? (inherited ? `默认 · ${reasoningDisplayLabels[inherited]}` : "默认")
    : "不可调";
  const canInherit = inherit && stops.length > 0;

  return (
    <div
      tabIndex={-1}
      className="composer-reasoning composer-setting-row composer-reasoning-control"
      data-state={activeLevel ? "explicit" : canInherit ? "inherited" : "unavailable"}
      data-level={activeLevel ?? "none"}
      title={title}
    >
      <div className="composer-reasoning-heading">
        <span id={`${id}-label`}>思考强度</span>
        <span
          className="composer-reasoning-value"
          id={`${id}-value`}
          data-level={activeLevel ?? undefined}
        >
          {caption}
        </span>
      </div>
      <div
        className="composer-reasoning-segments"
        role="radiogroup"
        aria-label={label}
        aria-disabled={disabled || !stops.length ? "true" : undefined}
        data-efforts={stops.join(",")}
        data-count={stops.length}
        data-empty={!stops.length || undefined}
        style={
          {
            "--reasoning-count": Math.max(1, stops.length + (canInherit ? 1 : 0)),
          } as CSSProperties
        }
      >
        {canInherit && (
          <label className="composer-reasoning-segment"
            data-selected={!activeLevel ? "true" : undefined}
            data-disabled={disabled ? "true" : undefined}>
            <Radio unstyled className="visually-hidden" name={`${id}-effort`}
              value="" checked={!activeLevel} disabled={disabled}
              onChange={() => onChange(undefined)} />
            <span className="composer-reasoning-segment-label">默认</span>
          </label>
        )}
        {stops.map((level, point) => {
          const isSelected = activeLevel === level;
          const isTrail =
            activeLevel !== undefined &&
            activeLevel !== "none" &&
            level !== "none" &&
            point < activeIndex;
          return (
            <label
              key={level}
              className="composer-reasoning-segment"
              data-level={level}
              data-selected={isSelected ? "true" : undefined}
              data-trail={isTrail ? "true" : undefined}
              data-disabled={disabled ? "true" : undefined}
              title={`${model} · ${reasoningDisplayLabels[level]} (${reasoningLabels[level]})`}
            >
              <Radio
                unstyled
                className="visually-hidden"
                name={`${id}-effort`}
                value={level}
                checked={isSelected}
                disabled={disabled || !stops.length}
                onChange={() => onChange(level)}
              />
              <span className="composer-reasoning-segment-label">
                {reasoningDisplayLabels[level]}
              </span>
            </label>
          );
        })}
      </div>
      {stops.length === 0 && (
        <small className="composer-reasoning-unavailable">
          当前模型不支持调节思考强度
        </small>
      )}
    </div>
  );
}
