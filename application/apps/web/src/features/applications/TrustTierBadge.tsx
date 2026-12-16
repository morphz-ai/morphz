import { useEffect, useState } from "react";
import { Shield, ShieldCheck } from "lucide-react";
import type {
  ConversationReadTier,
  TrustTier,
} from "../../../../../packages/cognitive-app-sdk/src/protocol.js";
import { applicationCall } from "../../application-transport.js";
import { Badge, Button, Checkbox, Field, Select } from "../../components/ui/index.js";

export type TrustPolicyDto = Readonly<{
  appId: string;
  trustTier: TrustTier;
  conversationReadTier: ConversationReadTier;
  allowMemoryRead: boolean;
  revision: number;
  updatedAt?: string;
}>;

const CONVERSATION_TIER_LABELS: Record<ConversationReadTier, string> = {
  none: "不读取",
  "app-scoped": "仅本应用对话",
  project: "当前项目对话",
  all: "全部对话",
};

/** Describe an app's runtime boundary for end-user badges and concise summaries. */
export function describeTrustTier(tier: TrustTier): {
  readonly label: string;
  readonly summary: string;
} {
  if (tier === "air-gapped") {
    return {
      label: "离线运行",
      summary: "不连接网络，数据仅留在本机。",
    };
  }
  return {
    label: "联网运行",
    summary: "可访问外部服务，不可读取全部对话与记忆。",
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
            : "读取设置失败，请重试。",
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
      setStatusNote("已保存");
    } catch (err) {
      setErrorText(
        err instanceof Error && err.message
          ? err.message
          : "保存失败，请重试。",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="cognitive-app-manager-section"
      aria-label="运行方式与隐私"
    >
      <div className="cognitive-app-manager-action-row">
        <h4>运行方式与隐私</h4>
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
      {loading && <p className="cognitive-app-manager-hint">加载中…</p>}
      {policy && (
        <div className="trust-tier-controls">
          <Field>
            对话读取范围
            <Select
              value={draftTier}
              disabled={disabled || saving}
              onChange={(e) =>
                setDraftTier(e.target.value as ConversationReadTier)
              }
            >
              <option value="none">{CONVERSATION_TIER_LABELS.none}</option>
              <option value="app-scoped">
                {CONVERSATION_TIER_LABELS["app-scoped"]}
              </option>
              <option value="project">
                {CONVERSATION_TIER_LABELS.project}
              </option>
              {effectiveTier === "air-gapped" && (
                <option value="all">{CONVERSATION_TIER_LABELS.all}</option>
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
              <span>允许读取记忆</span>
            </label>
          )}
          <div className="trust-tier-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={disabled || saving || !dirty}
              onClick={() => void savePolicy()}
            >
              {saving ? "保存中…" : "保存"}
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
