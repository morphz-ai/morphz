import { useId, type CSSProperties } from "react";
import { Radio } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import {
  reasoningDisplayLabels,
  reasoningEffortSchema,
  reasoningLabels,
  resolveReasoningEffort,
  type ReasoningEffort,
} from "../../../packages/core/src/inference.js";

/** Stepped intensity segmented control over Runtime-declared effort levels.
 * Every supported model selects an explicit effort without an ambiguous default. */
export function ComposerReasoningControl({
  value,
  levels,
  model,
  label: labelProp,
  title,
  disabled = false,
  onChange,
}: {
  value?: ReasoningEffort;
  levels: ReasoningEffort[];
  model: string;
  label?: string;
  title: string;
  disabled?: boolean;
  onChange(value?: ReasoningEffort): void;
}) {
  useLocale();
  const label = labelProp ?? t("conversation.reasoning.groupLabel");
  const id = useId();
  const stops = reasoningEffortSchema.options.filter((level) =>
    levels.includes(level),
  );
  const activeLevel = resolveReasoningEffort(stops, value);
  const activeIndex = activeLevel ? stops.indexOf(activeLevel) : -1;
  const caption = activeLevel
    ? reasoningDisplayLabels[activeLevel]
    : t("conversation.reasoning.unavailable");

  return (
    <div
      tabIndex={-1}
      className="composer-reasoning composer-setting-row composer-reasoning-control"
      data-state={activeLevel ? "explicit" : "unavailable"}
      data-level={activeLevel ?? "none"}
      title={title}
    >
      <div className="composer-reasoning-heading">
        <span id={`${id}-label`}>{t("conversation.reasoning.heading")}</span>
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
            "--reasoning-count": Math.max(1, stops.length),
          } as CSSProperties
        }
      >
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
          {t("conversation.reasoning.unsupportedHint")}
        </small>
      )}
    </div>
  );
}
