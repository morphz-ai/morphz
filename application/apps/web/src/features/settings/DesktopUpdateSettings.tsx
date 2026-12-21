import { useEffect, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import type { DesktopUpdateState } from "../../desktop.js";
import {
  Button,
} from "../../components/ui/index.js";
import {
  SettingsInlineBanner,
  SettingsRow,
} from "./SettingsPrimitives.js";
import { t, useLocale } from "../../i18n/index.js";

function statusDescription(state: DesktopUpdateState): string {
  switch (state.status) {
    case "disabled":
      if (state.disabledReason === "development_build") {
        return t("settings.dialog.system.updater.devDisabled");
      }
      if (state.disabledReason === "disabled_by_env") {
        return t("settings.dialog.system.updater.envDisabled");
      }
      return t("settings.dialog.system.updater.disabled");
    case "checking":
      return t("settings.dialog.system.updater.checking");
    case "downloading":
      return t("settings.dialog.system.updater.downloading");
    case "ready":
      return t("settings.dialog.system.updater.ready", {
        version: state.availableVersion || state.releaseName || "",
      });
    case "up_to_date":
      return t("settings.dialog.system.updater.upToDate");
    case "error":
      return t("settings.dialog.system.updater.error");
    case "idle":
    default:
      return t("settings.dialog.system.updater.idle");
  }
}

export function DesktopUpdateSettings({
  initialState,
  onStateChange,
}: {
  initialState?: DesktopUpdateState | null;
  onStateChange?: (state: DesktopUpdateState) => void;
}) {
  useLocale();
  const updater =
    typeof window !== "undefined" ? window.morphzDesktop?.updater : undefined;
  const [state, setState] = useState<DesktopUpdateState | null>(
    initialState ?? null,
  );
  const [actionBusy, setActionBusy] = useState(false);

  useEffect(() => {
    if (initialState) setState(initialState);
  }, [initialState]);

  useEffect(() => {
    if (!updater) return;
    let active = true;
    void updater.state().then((next) => {
      if (!active) return;
      setState(next);
      onStateChange?.(next);
    });
    const off = updater.onState((next) => {
      if (!active) return;
      setState(next);
      onStateChange?.(next);
    });
    return () => {
      active = false;
      off();
    };
  }, [updater, onStateChange]);

  if (!updater || !state) return null;

  async function handleCheck() {
    if (!updater || actionBusy) return;
    setActionBusy(true);
    try {
      const next = await updater.check();
      setState(next);
      onStateChange?.(next);
    } finally {
      setActionBusy(false);
    }
  }

  async function handleInstall() {
    if (!updater || actionBusy || state?.installing) return;
    setActionBusy(true);
    try {
      const next = await updater.install();
      setState(next);
      onStateChange?.(next);
    } finally {
      setActionBusy(false);
    }
  }

  const busy =
    actionBusy ||
    state.status === "checking" ||
    state.status === "downloading" ||
    state.installing;

  return (
    <>
      <SettingsRow
        label={t("settings.dialog.system.updater.version", {
          version: state.currentVersion,
        })}
        description={statusDescription(state)}
        control={
          state.status === "ready" ? (
            <Button
              type="button"
              size="sm"
              disabled={state.installing || actionBusy}
              onClick={() => void handleInstall()}
            >
              <Download size={14} aria-hidden="true" />
              {state.installing
                ? t("settings.dialog.system.updater.installing")
                : t("settings.dialog.system.updater.restartAndUpdate")}
            </Button>
          ) : (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!state.enabled || busy}
              onClick={() => void handleCheck()}
            >
              <RefreshCw
                size={14}
                className={state.status === "checking" ? "animate-spin" : undefined}
                aria-hidden="true"
              />
              {t("settings.dialog.system.updater.check")}
            </Button>
          )
        }
      />
      {state.status === "ready" && state.releaseNotes && (
        <div className="settings-row-embed">
          <p className="settings-description m-0 whitespace-pre-wrap">
            {state.releaseNotes}
          </p>
        </div>
      )}
      {state.error && (
        <div className="settings-row-embed">
          <SettingsInlineBanner tone="error">{state.error}</SettingsInlineBanner>
        </div>
      )}
    </>
  );
}
