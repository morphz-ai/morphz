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
import { setLocale, useI18n, type AppLocale } from "./i18n/index.js";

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
  const { t } = useI18n();
  const sliderId = useId();
  const isDefault = Math.abs(value - defaultValue) < 0.001;
  const defaultRatio = (defaultValue - min) / (max - min);
  const progress = ((value - min) / (max - min)) * 100;
  const valueLabel = isDefault ? t("common.default") : `${Math.round(value * 100)}%`;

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
  const { locale, t } = useI18n();
  const activeLocale: AppLocale = prefs.locale ?? locale;
  const backdropHint = showBackdropHint
    ? prefs.ambientBackdrop === "solid"
      ? t("appearance.hintSolid")
      : prefs.ambientBackdrop === "scenery"
        ? prefs.motion === "reduce"
          ? t("appearance.hintSceneryReduced")
          : t("appearance.hintScenery")
        : prefs.motion === "reduce"
          ? t("appearance.hintButterflyReduced")
          : t("appearance.hintButterfly")
    : null;

  return (
    <>
      <span className="section-label">{t("appearance.language")}</span>
      <div className="mode-options" role="group" aria-label={t("appearance.language")}>
        {(
          [
            ["zh-CN", "简体中文"],
            ["en", "English"],
          ] as const
        ).map(([value, label]) => (
          <Button
            unstyled
            key={value}
            type="button"
            aria-pressed={activeLocale === value}
            onClick={() => {
              setLocale(value);
              onPreference({ locale: value });
            }}
          >
            {label}
          </Button>
        ))}
      </div>
      <span className="section-label">{t("appearance.mode")}</span>
      <div className="mode-options" role="group" aria-label={t("appearance.mode")}>
        {(["system", "light", "dark"] as const).map((mode) => (
          <Button
            unstyled
            key={mode}
            aria-pressed={prefs.appearance === mode}
            onClick={() => onPreference({ appearance: mode })}
          >
            {mode === "system"
              ? t("appearance.modeSystem")
              : mode === "light"
                ? t("appearance.modeLight")
                : t("appearance.modeDark")}
          </Button>
        ))}
      </div>
      <span className="section-label">{t("appearance.accent")}</span>
      <div className="color-options" role="group" aria-label={t("appearance.accent")}>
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
            {accent === "cyan"
              ? t("appearance.accentCyan")
              : accent === "iris"
                ? t("appearance.accentIris")
                : accent === "coral"
                  ? t("appearance.accentCoral")
                  : t("appearance.accentMono")}
          </Button>
        ))}
      </div>
      <div className="appearance-backdrop-group">
        <span className="section-label">{t("appearance.backdrop")}</span>
        <div className="mode-options" role="group" aria-label={t("appearance.backdrop")}>
          {(
            [
              ["scenery", t("appearance.backdropScenery")],
              ["butterfly", t("appearance.backdropButterfly")],
              ["solid", t("appearance.backdropSolid")],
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
            label={t("appearance.backdropIntensity")}
            min={BACKDROP_INTENSITY_MIN}
            max={BACKDROP_INTENSITY_MAX}
            defaultValue={BACKDROP_INTENSITY_DEFAULT}
            value={prefs.backdropIntensity}
            resetLabel={t("appearance.resetBackdropIntensity")}
            resetTitle={t("appearance.resetBackdropIntensityTitle")}
            onChange={(next) => onPreference({ backdropIntensity: next })}
            onReset={() =>
              onPreference({ backdropIntensity: BACKDROP_INTENSITY_DEFAULT })
            }
          />
        )}
        {prefs.ambientBackdrop === "butterfly" && (
          <AppearanceRangeSlider
            controlKey="butterfly-scale"
            label={t("appearance.butterflyScale")}
            min={BUTTERFLY_SCALE_MIN}
            max={BUTTERFLY_SCALE_MAX}
            defaultValue={BUTTERFLY_SCALE_DEFAULT}
            value={prefs.butterflyScale}
            resetLabel={t("appearance.resetButterflyScale")}
            resetTitle={t("appearance.resetButterflyScaleTitle")}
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
  const { t } = useI18n();
  return (
    <ComposerOptions
      label={t("appearance.settings")}
      menuLabel={t("appearance.settingsPanel")}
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
            {t("appearance.moreSettings")}
          </Button>
        </div>
      )}
    />
  );
}
