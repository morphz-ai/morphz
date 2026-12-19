import { useEffect, useState } from "react";
import { Shield, ShieldCheck } from "lucide-react";
import type {
  ConversationReadTier,
  TrustTier,
} from "../../../../../packages/cognitive-app-sdk/src/protocol.js";
import { applicationCall } from "../../application-transport.js";
import { Badge, Button, Checkbox, Field, Select } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";

export type TrustPolicyDto = Readonly<{
  appId: string;
  trustTier: TrustTier;
  conversationReadTier: ConversationReadTier;
  allowMemoryRead: boolean;
  revision: number;
  updatedAt?: string;
}>;

function getConversationTierLabels(): Record<ConversationReadTier, string> {
  return {
    none: t("applications.trust.conversation.none"),
    "app-scoped": t("applications.trust.conversation.appScoped"),
    project: t("applications.trust.conversation.project"),
    all: t("applications.trust.conversation.all"),
  };
}

/** Describe an app's runtime boundary for end-user badges and concise summaries. */
export function describeTrustTier(tier: TrustTier): {
  readonly label: string;
  readonly summary: string;
} {
  if (tier === "air-gapped") {
    return {
      label: t("applications.trust.tier.airGapped.label"),
      summary: t("applications.trust.tier.airGapped.summary"),
    };
  }
  return {
    label: t("applications.trust.tier.connected.label"),
    summary: t("applications.trust.tier.connected.summary"),
  };
}

/** On-demand foreground editor for an app's runtime boundary and conversation access. */
export function TrustTierSection({
  appId,
  csrfToken,
  disabled,
}: {
  appId: string;
  csrfToken: string;
  disabled: boolean;
}) {
  useLocale();
  const conversationTierLabels = getConversationTierLabels();
  const [policy, setPolicy] = useState<TrustPolicyDto | null>(null);
  const [draftTier, setDraftTier] = useState<ConversationReadTier>("app-scoped");
  const [draftMemory, setDraftMemory] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setPolicy(null);
    setLoading(true);
    setErrorText(null);
    setStatusNote(null);
    void applicationCall(
      "cognitive-app-sdk.trust-policy.get",
      { appId },
      { identityGeneration: csrfToken, signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        const next = res as TrustPolicyDto;
        setPolicy(next);
        setDraftTier(next.conversationReadTier);
        setDraftMemory(Boolean(next.allowMemoryRead));
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setErrorText(
          err instanceof Error && err.message
            ? err.message
            : t("applications.trust.loadError"),
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [appId, csrfToken]);

  const effectiveTier: TrustTier = policy?.trustTier ?? "connected";
  const tierInfo = describeTrustTier(effectiveTier);
  const dirty =
    policy !== null &&
    (draftTier !== policy.conversationReadTier ||
      draftMemory !== Boolean(policy.allowMemoryRead));

  async function savePolicy() {
    if (!policy) return;
    setSaving(true);
    setErrorText(null);
    setStatusNote(null);
    try {
      const updated = (await applicationCall(
        "cognitive-app-sdk.trust-policy.set",
        {
          appId,
          trustTier: policy.trustTier,
          conversationReadTier: draftTier,
          allowMemoryRead: effectiveTier === "air-gapped" ? draftMemory : false,
        },
        { identityGeneration: csrfToken, signal: AbortSignal.timeout(8000) },
      )) as TrustPolicyDto;
      setPolicy(updated);
      setDraftTier(updated.conversationReadTier);
      setDraftMemory(Boolean(updated.allowMemoryRead));
      setStatusNote(t("applications.common.saved"));
    } catch (err) {
      setErrorText(
        err instanceof Error && err.message
          ? err.message
          : t("applications.trust.saveError"),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="cognitive-app-manager-section"
      aria-label={t("applications.trust.sectionTitle")}
    >
      <div className="cognitive-app-manager-action-row">
        <h4>{t("applications.trust.sectionTitle")}</h4>
        <Badge variant={effectiveTier === "air-gapped" ? "accent" : "default"}>
          {effectiveTier === "air-gapped" ? (
            <ShieldCheck size={12} aria-hidden="true" />
          ) : (
            <Shield size={12} aria-hidden="true" />
          )}
          <span>{tierInfo.label}</span>
        </Badge>
      </div>
      <p className="cognitive-app-manager-hint">{tierInfo.summary}</p>
      {loading && (
        <p className="cognitive-app-manager-hint">
          {t("applications.common.loading")}
        </p>
      )}
      {policy && (
        <div className="trust-tier-controls">
          <Field>
            {t("applications.trust.conversationScopeLabel")}
            <Select
              value={draftTier}
              disabled={disabled || saving}
              onChange={(e) =>
                setDraftTier(e.target.value as ConversationReadTier)
              }
            >
              <option value="none">{conversationTierLabels.none}</option>
              <option value="app-scoped">
                {conversationTierLabels["app-scoped"]}
              </option>
              <option value="project">
                {conversationTierLabels.project}
              </option>
              {effectiveTier === "air-gapped" && (
                <option value="all">{conversationTierLabels.all}</option>
              )}
            </Select>
          </Field>
          {effectiveTier === "air-gapped" && (
            <label className="trust-tier-checkbox">
              <Checkbox
                checked={draftMemory}
                disabled={disabled || saving}
                onChange={(e) => setDraftMemory(e.target.checked)}
              />
              <span>{t("applications.trust.allowMemoryRead")}</span>
            </label>
          )}
          <div className="trust-tier-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={disabled || saving || !dirty}
              onClick={() => void savePolicy()}
            >
              {saving
                ? t("applications.common.saving")
                : t("applications.common.save")}
            </Button>
            {statusNote && (
              <span className="cognitive-app-manager-hint" role="status">
                {statusNote}
              </span>
            )}
          </div>
        </div>
      )}
      {errorText && (
        <p className="cognitive-app-manager-hint" role="alert">
          {errorText}
        </p>
      )}
    </section>
  );
}
