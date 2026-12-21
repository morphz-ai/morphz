import { useCallback, useEffect, useState } from "react";
import { Link2, Mail, RefreshCw, Unlink } from "lucide-react";
import { scopeCloudFetch } from "./cloud-workspace-agent.js";
import type { DesktopCloudIdentitySummary } from "./desktop.js";
import { Badge, Button, Input } from "./components/ui/index.js";
import {
  SettingsGroup,
  SettingsInlineBanner,
  SettingsRow,
} from "./features/settings/SettingsPrimitives.js";
import { t, useLocale } from "./i18n/index.js";

type AvailableProvider = { id: string; label: string };

function providerTitle(id: string): string {
  switch (id) {
    case "github":
      return "GitHub";
    case "google":
      return "Google";
    case "wechat_web":
    case "wechat":
      return t("settings.cloud.identities.providerWechat");
    case "x":
      return "X";
    case "facebook":
      return "Facebook";
    case "email":
      return t("settings.cloud.identities.providerEmail");
    default:
      return id;
  }
}

function providerPathSegment(id: string): string {
  return id === "wechat_web" ? "wechat" : id;
}

function formatIdentitySublabel(item: DesktopCloudIdentitySummary): string {
  if (item.displayHandle) return `@${item.displayHandle}`;
  if (item.displayName) return item.displayName;
  return item.subject;
}

export function CloudIdentitiesGroup({
  accountId,
  active,
  isWebMode,
  onChanged,
}: {
  accountId?: string;
  active: boolean;
  isWebMode: boolean;
  onChanged?: () => void;
}) {
  useLocale();
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [identities, setIdentities] = useState<DesktopCloudIdentitySummary[]>([]);
  const [availableProviders, setAvailableProviders] = useState<AvailableProvider[]>([]);
  const [emailOtpEnabled, setEmailOtpEnabled] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [emailFormOpen, setEmailFormOpen] = useState(false);
  const [emailInput, setEmailInput] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [cooldownSec, setCooldownSec] = useState(0);

  useEffect(() => {
    if (cooldownSec <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSec]);

  const loadIdentities = useCallback(async () => {
    if (!active) return;
    if (!cloudBridge?.listIdentities && !isWebMode) return;
    setLoading(true);
    setError("");
    try {
      let data: {
        identities: DesktopCloudIdentitySummary[];
        availableProviders: AvailableProvider[];
        emailOtpEnabled: boolean;
      };
      if (cloudBridge?.listIdentities && !isWebMode) {
        data = await cloudBridge.listIdentities(accountId);
      } else {
        const res = await scopeCloudFetch("/api/cloud/identities", {
          method: "GET",
          credentials: "same-origin",
          redirect: "error",
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(
            payload?.error?.message || t("settings.cloud.identities.loadFailed"),
          );
        }
        data = await res.json();
      }
      setIdentities(Array.isArray(data.identities) ? data.identities : []);
      setAvailableProviders(
        Array.isArray(data.availableProviders) ? data.availableProviders : [],
      );
      setEmailOtpEnabled(Boolean(data.emailOtpEnabled));
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : t("settings.cloud.identities.loadFailed"),
      );
    } finally {
      setLoading(false);
    }
  }, [active, accountId, cloudBridge, isWebMode]);

  useEffect(() => {
    if (!active) return;
    void loadIdentities();
  }, [active, loadIdentities]);

  async function handleStartBind(providerId: string) {
    setBusyKey(`bind:${providerId}`);
    setError("");
    setNotice("");
    try {
      if (cloudBridge?.startBindIdentity && !isWebMode) {
        await cloudBridge.startBindIdentity(providerId, accountId);
        setNotice(t("settings.cloud.identities.bindBrowserOpened"));
        return;
      }
      const seg = providerPathSegment(providerId);
      const res = await scopeCloudFetch(
        `/api/cloud/identities/bind/${encodeURIComponent(seg)}/start`,
        {
          method: "POST",
          credentials: "same-origin",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ next: window.location.pathname || "/app" }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || typeof data.authorize_url !== "string") {
        throw new Error(
          data?.error?.message || t("settings.cloud.identities.bindFailed"),
        );
      }
      window.location.assign(data.authorize_url);
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : t("settings.cloud.identities.bindFailed"),
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSendEmailCode() {
    const email = emailInput.trim();
    if (!email) {
      setError(t("settings.cloud.identities.emailRequired"));
      return;
    }
    setBusyKey("email:send");
    setError("");
    setNotice("");
    try {
      let data: { resendAfterSeconds?: number };
      if (cloudBridge?.sendBindEmailOtp && !isWebMode) {
        data = await cloudBridge.sendBindEmailOtp(email, accountId);
      } else {
        const res = await scopeCloudFetch("/api/cloud/identities/bind/email/send", {
          method: "POST",
          credentials: "same-origin",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email }),
        });
        data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            (data as { error?: { message?: string } })?.error?.message ||
              t("settings.cloud.identities.emailSendFailed"),
          );
        }
      }
      setCooldownSec(Math.max(1, Number(data.resendAfterSeconds ?? 60)));
      setNotice(t("settings.cloud.identities.emailCodeSent"));
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : t("settings.cloud.identities.emailSendFailed"),
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleVerifyEmailBind(event: React.FormEvent) {
    event.preventDefault();
    const email = emailInput.trim();
    const code = codeInput.trim();
    if (!email || !code) {
      setError(t("settings.cloud.identities.emailAndCodeRequired"));
      return;
    }
    setBusyKey("email:verify");
    setError("");
    setNotice("");
    try {
      if (cloudBridge?.verifyBindEmailOtp && !isWebMode) {
        await cloudBridge.verifyBindEmailOtp(email, code, accountId);
      } else {
        const res = await scopeCloudFetch("/api/cloud/identities/bind/email/verify", {
          method: "POST",
          credentials: "same-origin",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, code }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            data?.error?.message || t("settings.cloud.identities.bindFailed"),
          );
        }
      }
      setEmailFormOpen(false);
      setEmailInput("");
      setCodeInput("");
      setNotice(t("settings.cloud.identities.bindSuccess"));
      await loadIdentities();
      onChanged?.();
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : t("settings.cloud.identities.bindFailed"),
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUnlink(item: DesktopCloudIdentitySummary) {
    setBusyKey(`unlink:${item.provider}:${item.subject}`);
    setError("");
    setNotice("");
    try {
      if (cloudBridge?.unlinkIdentity && !isWebMode) {
        await cloudBridge.unlinkIdentity(item.provider, item.subject, accountId);
      } else {
        const seg = providerPathSegment(item.provider);
        const res = await scopeCloudFetch(
          `/api/cloud/identities/${encodeURIComponent(seg)}`,
          {
            method: "DELETE",
            credentials: "same-origin",
            redirect: "error",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ subject: item.subject }),
          },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            data?.error?.message || t("settings.cloud.identities.unlinkFailed"),
          );
        }
      }
      setNotice(t("settings.cloud.identities.unlinkSuccess"));
      await loadIdentities();
      onChanged?.();
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : t("settings.cloud.identities.unlinkFailed"),
      );
    } finally {
      setBusyKey(null);
    }
  }

  const canUnlink = identities.length > 1;
  const boundProviderSet = new Set(identities.map((item) => item.provider));
  const bindableProviders = availableProviders.filter(
    (provider) => !boundProviderSet.has(provider.id),
  );

  return (
    <SettingsGroup
      title={t("settings.cloud.identities.heading")}
      actions={
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={loading || Boolean(busyKey)}
          onClick={() => void loadIdentities()}
        >
          <RefreshCw size={12} aria-hidden="true" />
          {t("settings.cloud.identities.refresh")}
        </Button>
      }
    >
      {error && (
        <div className="settings-row-embed">
          <SettingsInlineBanner tone="error">{error}</SettingsInlineBanner>
        </div>
      )}
      {notice && (
        <div className="settings-row-embed">
          <SettingsInlineBanner tone="info">{notice}</SettingsInlineBanner>
        </div>
      )}

      {identities.length === 0 ? (
        <SettingsRow
          label={
            loading
              ? t("settings.cloud.identities.loading")
              : t("settings.cloud.identities.empty")
          }
        />
      ) : (
        identities.map((item) => {
          const unlinkBusy = busyKey === `unlink:${item.provider}:${item.subject}`;
          return (
            <SettingsRow
              key={`${item.provider}:${item.subject}`}
              label={
                <span className="inline-flex items-center gap-2">
                  <span>{providerTitle(item.provider)}</span>
                  <Badge variant="outline">
                    {t("settings.cloud.identities.linkedBadge")}
                  </Badge>
                </span>
              }
              description={formatIdentitySublabel(item)}
              control={
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={!canUnlink || loading || Boolean(busyKey)}
                  title={
                    canUnlink
                      ? t("settings.cloud.identities.unlink")
                      : t("settings.cloud.identities.keepAtLeastOne")
                  }
                  onClick={() => void handleUnlink(item)}
                >
                  <Unlink size={12} aria-hidden="true" />
                  {unlinkBusy
                    ? t("settings.cloud.identities.unlinking")
                    : t("settings.cloud.identities.unlink")}
                </Button>
              }
            />
          );
        })
      )}

      {(bindableProviders.length > 0 || emailOtpEnabled) && (
        <div className="settings-row-embed flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {emailOtpEnabled && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={Boolean(busyKey)}
                onClick={() => {
                  setError("");
                  setNotice("");
                  setEmailFormOpen((prev) => !prev);
                }}
              >
                <Mail size={12} aria-hidden="true" />
                {t("settings.cloud.identities.bindEmail")}
              </Button>
            )}
            {bindableProviders.map((provider) => (
              <Button
                key={provider.id}
                type="button"
                size="xs"
                variant="secondary"
                disabled={Boolean(busyKey)}
                onClick={() => void handleStartBind(provider.id)}
              >
                <Link2 size={12} aria-hidden="true" />
                {t("settings.cloud.identities.bindProvider", {
                  provider: providerTitle(provider.id),
                })}
              </Button>
            ))}
          </div>

          {emailOtpEnabled && emailFormOpen && (
            <form
              className="flex flex-wrap items-center gap-2 pt-1"
              onSubmit={(event) => void handleVerifyEmailBind(event)}
            >
              <Input
                type="email"
                aria-label={t("settings.cloud.identities.emailAria")}
                placeholder={t("settings.cloud.identities.emailPlaceholder")}
                value={emailInput}
                onChange={(event) => setEmailInput(event.target.value)}
                disabled={Boolean(busyKey)}
                className="h-8 max-w-[220px]"
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={Boolean(busyKey) || cooldownSec > 0 || !emailInput.trim()}
                onClick={() => void handleSendEmailCode()}
              >
                {cooldownSec > 0
                  ? `${cooldownSec}s`
                  : t("settings.cloud.identities.sendCode")}
              </Button>
              <Input
                type="text"
                inputMode="numeric"
                maxLength={6}
                aria-label={t("settings.cloud.identities.codeAria")}
                placeholder={t("settings.cloud.identities.codePlaceholder")}
                value={codeInput}
                onChange={(event) => setCodeInput(event.target.value)}
                disabled={Boolean(busyKey)}
                className="h-8 max-w-[120px] font-mono"
              />
              <Button
                type="submit"
                size="xs"
                variant="primary"
                disabled={Boolean(busyKey) || !emailInput.trim() || codeInput.trim().length !== 6}
              >
                {t("settings.cloud.identities.confirmBind")}
              </Button>
            </form>
          )}
        </div>
      )}

      {!canUnlink && identities.length === 1 && (
        <div className="settings-row-embed">
          <div className="settings-row-desc">
            {t("settings.cloud.identities.keepAtLeastOne")}
          </div>
        </div>
      )}
    </SettingsGroup>
  );
}
