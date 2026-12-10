import { type CSSProperties, useId } from "react";
import { Palette, RotateCcw } from "lucide-react";
import { ComposerOptions } from "./ComposerOptions.js";
import { Button, Separator, Slider } from "./components/ui/index.js";
import {
  BACKDROP_INTENSITY_DEFAULT,
  BACKDROP_INTENSITY_MAX,
  BACKDROP_INTENSITY_MIN,
  BUTTERFLY_SCALE_DEFAULT,
  BUTTERFLY_SCALE_MAX,
  BUTTERFLY_SCALE_MIN,
  type InterfacePreferences,
} from "./interface-preferences.js";

type Props = {
  prefs: InterfacePreferences;
  onPreference: (update: Partial<InterfacePreferences>) => void;
};

function AppearanceRangeSlider({
  controlKey,
  label,
  min,
  max,
  step = 0.05,
  defaultValue,
  value,
  resetLabel,
  resetTitle,
  onChange,
  onReset,
}: {
  controlKey: string;
  label: string;
  min: number;
  max: number;
  step?: number;
  defaultValue: number;
  value: number;
  resetLabel: string;
  resetTitle: string;
  onChange: (next: number) => void;
  onReset: () => void;
}) {
  const sliderId = useId();
  const isDefault = Math.abs(value - defaultValue) < 0.001;
  const defaultRatio = (defaultValue - min) / (max - min);
  const progress = ((value - min) / (max - min)) * 100;
  const valueLabel = isDefault ? "默认" : `${Math.round(value * 100)}%`;

  return (
    <div className="appearance-butterfly-scale" data-control={controlKey}>
      <div className="appearance-butterfly-scale-head">
        <label className="section-label" htmlFor={sliderId}>
          {label}
        </label>
        <span className="appearance-butterfly-scale-meta">
          {!isDefault && (
            <Button
              unstyled
              type="button"
              className="appearance-butterfly-reset"
              aria-label={resetLabel}
              title={resetTitle}
              onClick={onReset}
            >
              <RotateCcw size={12} aria-hidden="true" />
            </Button>
          )}
          <output htmlFor={sliderId} data-custom={!isDefault || undefined}>
            {valueLabel}
          </output>
        </span>
      </div>
      <div
        className="appearance-butterfly-rail"
        style={
          {
            "--butterfly-range-progress": `${progress}%`,
            "--butterfly-default-ratio": String(defaultRatio),
          } as CSSProperties
        }
      >
        <span
          className="appearance-butterfly-detent"
          data-active={isDefault ? "true" : undefined}
          aria-hidden="true"
        />
        <Slider
          unstyled
          id={sliderId}
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
        />
      </div>
    </div>
  );
}

/** The quick menu and Settings edit the same values and use the same controls. */
export function AppearanceChoices({
  prefs,
  onPreference,
  onAccent,
  showBackdropHint = false,
}: Props & { onAccent?: () => void; showBackdropHint?: boolean }) {
  const backdropHint = showBackdropHint
    ? prefs.ambientBackdrop === "solid"
      ? "使用纯色背景，不启用半透明毛玻璃效果。"
      : prefs.ambientBackdrop === "scenery"
        ? prefs.motion === "reduce"
          ? "已开启减少动画，当前保留静态光影磨砂质感。"
          : "在界面底层呈现柔和光影与半透明毛玻璃质感，亮色与暗色模式均支持。"
        : prefs.motion === "reduce"
          ? "已开启减少动画，当前保留静态磨砂质感。"
          : "在界面底层呈现 3D 动态蓝闪蝶与半透明毛玻璃质感，亮色与暗色模式均支持。"
    : null;

  return (
    <>
      <span className="section-label">外观模式</span>
      <div className="mode-options" role="group" aria-label="外观模式">
        {(["system", "light", "dark"] as const).map((mode) => (
          <Button
            unstyled
            key={mode}
            aria-pressed={prefs.appearance === mode}
            onClick={() => onPreference({ appearance: mode })}
          >
            {{ system: "跟随系统", light: "亮色", dark: "暗色" }[mode]}
          </Button>
        ))}
      </div>
      <span className="section-label">主题色</span>
      <div className="color-options" role="group" aria-label="主题色">
        {(["cyan", "iris", "coral", "mono"] as const).map((accent) => (
          <Button
            unstyled
            key={accent}
            aria-pressed={prefs.accent === accent}
            onClick={() => {
              onPreference({ accent });
              onAccent?.();
            }}
          >
            <span className={`swatch ${accent}`} />
            {
              {
                cyan: "电光青",
                iris: "鸢尾紫",
                coral: "暖珊瑚",
                mono: "纯单色",
              }[accent]
            }
          </Button>
        ))}
      </div>
      <div className="appearance-backdrop-group">
        <span className="section-label">背景</span>
        <div className="mode-options" role="group" aria-label="背景">
          {(
            [
              ["scenery", "光影"],
              ["butterfly", "蝴蝶"],
              ["solid", "纯色"],
            ] as const
          ).map(([value, label]) => (
            <Button
              unstyled
              key={value}
              type="button"
              aria-pressed={prefs.ambientBackdrop === value}
              onClick={() => onPreference({ ambientBackdrop: value })}
            >
              {label}
            </Button>
          ))}
        </div>
        {prefs.ambientBackdrop !== "solid" && (
          <AppearanceRangeSlider
            controlKey="backdrop-intensity"
            label="背景强度"
            min={BACKDROP_INTENSITY_MIN}
            max={BACKDROP_INTENSITY_MAX}
            defaultValue={BACKDROP_INTENSITY_DEFAULT}
            value={prefs.backdropIntensity}
            resetLabel="恢复默认背景强度"
            resetTitle="恢复为默认背景强度 (100%)"
            onChange={(next) => onPreference({ backdropIntensity: next })}
            onReset={() =>
              onPreference({ backdropIntensity: BACKDROP_INTENSITY_DEFAULT })
            }
          />
        )}
        {prefs.ambientBackdrop === "butterfly" && (
          <AppearanceRangeSlider
            controlKey="butterfly-scale"
            label="蝴蝶大小"
            min={BUTTERFLY_SCALE_MIN}
            max={BUTTERFLY_SCALE_MAX}
            defaultValue={BUTTERFLY_SCALE_DEFAULT}
            value={prefs.butterflyScale}
            resetLabel="恢复默认蝴蝶大小"
            resetTitle="恢复为与开屏一致的默认大小 (100%)"
            onChange={(next) => onPreference({ butterflyScale: next })}
            onReset={() =>
              onPreference({ butterflyScale: BUTTERFLY_SCALE_DEFAULT })
            }
          />
        )}
        {backdropHint && (
          <p className="appearance-backdrop-hint">{backdropHint}</p>
        )}
      </div>
    </>
  );
}

export function AppearanceMenu({
  prefs,
  onPreference,
  onSettings,
}: Props & { onSettings: () => void }) {
  return (
    <ComposerOptions
      label="外观设置"
      menuLabel="外观设置面板"
      below
      triggerClassName="icon-button appearance-trigger"
      triggerIcon={<Palette />}
      menuClassName="appearance-menu"
      options={[]}
      content={(close) => (
        <div className="appearance-settings">
          <AppearanceChoices prefs={prefs} onPreference={onPreference} />
          <Separator className="my-2" />
          <Button
            variant="secondary"
            size="sm"
            className="appearance-more secondary-action"
            onClick={() => {
              close();
              onSettings();
            }}
          >
            更多外观设置
          </Button>
        </div>
      )}
    />
  );
}
