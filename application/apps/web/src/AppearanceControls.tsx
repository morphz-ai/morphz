import { useId } from "react";
import { Palette } from "lucide-react";
import { ComposerOptions } from "./ComposerOptions.js";
import { Button, Separator, Slider } from "./components/ui/index.js";
import {
  BUTTERFLY_SCALE_MAX,
  BUTTERFLY_SCALE_MIN,
  type InterfacePreferences,
} from "./interface-preferences.js";

type Props = {
  prefs: InterfacePreferences;
  onPreference: (update: Partial<InterfacePreferences>) => void;
};

/** The quick menu and Settings edit the same values and use the same controls. */
export function AppearanceChoices({
  prefs,
  onPreference,
  onAccent,
  showBackdropHint = false,
}: Props & { onAccent?: () => void; showBackdropHint?: boolean }) {
  const sliderId = useId();
  const backdropHint = showBackdropHint
    ? prefs.appearance === "light"
      ? "仅在暗色模式下生效，切换至暗色后自动呈现。"
      : prefs.ambientBackdrop === "solid"
        ? "使用深色纯色背景，不启用半透明毛玻璃效果。"
        : prefs.motion === "reduce"
          ? "已开启减少动画，当前保留静态星空磨砂质感。"
          : prefs.ambientBackdrop === "cosmos"
            ? "在界面底层呈现 3D 动态星空与蓝闪蝶，并启用半透明毛玻璃质感。"
            : "在界面底层呈现深空星点与半透明毛玻璃质感。"
    : prefs.appearance === "light"
      ? "仅在暗色模式下生效。"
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
        <span className="section-label">暗色背景</span>
        <div className="mode-options" role="group" aria-label="暗色背景">
          {(
            [
              ["stars", "星空"],
              ["cosmos", "星空蝴蝶"],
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
        {prefs.ambientBackdrop === "cosmos" && (
          <div className="appearance-butterfly-scale">
            <div className="appearance-butterfly-scale-head">
              <label htmlFor={sliderId}>蝴蝶大小</label>
              <output htmlFor={sliderId}>
                {Math.round(prefs.butterflyScale * 100)}%
              </output>
            </div>
            <Slider
              id={sliderId}
              aria-label="蝴蝶大小"
              min={BUTTERFLY_SCALE_MIN}
              max={BUTTERFLY_SCALE_MAX}
              step={0.05}
              value={prefs.butterflyScale}
              onChange={(event) =>
                onPreference({
                  butterflyScale: Number(event.target.value),
                })
              }
            />
          </div>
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
