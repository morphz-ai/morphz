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
import {
  SettingsGroup,
  SettingsRow,
  SettingsSegmented,
} from "./features/settings/SettingsPrimitives.js";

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
  includeLanguage = true,
  layout = "menu",
  highlightedAnchor = null,
}: Props & {
  onAccent?: () => void;
  showBackdropHint?: boolean;
  includeLanguage?: boolean;
  layout?: "menu" | "settings";
  highlightedAnchor?: string | null;
}) {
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

  if (layout === "settings") {
    return (
      <>
        <SettingsGroup
          id="settings-card-theme"
          title={t("settings.dialog.appearance.themeGroup")}
          highlighted={highlightedAnchor === "settings-card-theme"}
        >
          {includeLanguage && (
            <SettingsRow
              label={t("appearance.language")}
              control={
                <SettingsSegmented
                  ariaLabel={t("appearance.language")}
                  value={activeLocale}
                  options={[
                    { value: "zh-CN", label: "简体中文" },
                    { value: "en", label: "English" },
                  ]}
                  onChange={(value) => {
                    setLocale(value);
                    onPreference({ locale: value });
                  }}
                />
              }
            />
          )}
          <SettingsRow
            label={t("appearance.mode")}
            control={
              <SettingsSegmented
                ariaLabel={t("appearance.mode")}
                value={prefs.appearance}
                options={[
                  { value: "system", label: t("appearance.modeSystem") },
                  { value: "light", label: t("appearance.modeLight") },
                  { value: "dark", label: t("appearance.modeDark") },
                ]}
                onChange={(mode) => onPreference({ appearance: mode })}
              />
            }
          />
          <div className="settings-row-item is-start settings-accent-row">
            <div className="settings-row-text">
              <div className="settings-row-label">{t("appearance.accent")}</div>
            </div>
            <div
              className="settings-accent-grid"
              role="group"
              aria-label={t("appearance.accent")}
            >
              {(["cyan", "iris", "coral", "mono"] as const).map((accent) => (
                <Button
                  key={accent}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={
                    prefs.accent === accent
                      ? "settings-accent-chip border-[var(--studio-accent)] bg-[var(--studio-accent-soft)] text-[var(--studio-ink)] font-semibold hover:bg-[var(--studio-accent-soft)]"
                      : "settings-accent-chip border-[var(--studio-border)] bg-[var(--studio-control-fill)] text-[var(--studio-ink-secondary)]"
                  }
                  aria-pressed={prefs.accent === accent}
                  onClick={() => {
                    onPreference({ accent });
                    onAccent?.();
                  }}
                >
                  <span className={`swatch ${accent}`} aria-hidden="true" />
                  <span>
                    {accent === "cyan"
                      ? t("appearance.accentCyan")
                      : accent === "iris"
                        ? t("appearance.accentIris")
                        : accent === "coral"
                          ? t("appearance.accentCoral")
                          : t("appearance.accentMono")}
                  </span>
                </Button>
              ))}
            </div>
          </div>
        </SettingsGroup>

        <SettingsGroup
          id="settings-card-backdrop"
          title={t("settings.dialog.appearance.backdropGroup")}
          highlighted={highlightedAnchor === "settings-card-backdrop"}
        >
          <SettingsRow
            label={t("appearance.backdrop")}
            description={backdropHint}
            control={
              <SettingsSegmented
                ariaLabel={t("appearance.backdrop")}
                value={prefs.ambientBackdrop}
                options={[
                  { value: "scenery", label: t("appearance.backdropScenery") },
                  { value: "butterfly", label: t("appearance.backdropButterfly") },
                  { value: "solid", label: t("appearance.backdropSolid") },
                ]}
                onChange={(ambientBackdrop) =>
                  onPreference({ ambientBackdrop })
                }
              />
            }
          />
          {prefs.ambientBackdrop !== "solid" && (
            <div className="settings-row-embed appearance-settings-sliders">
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
            </div>
          )}
        </SettingsGroup>
      </>
    );
  }

  return (
    <>
      {includeLanguage && (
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
        </>
      )}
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
