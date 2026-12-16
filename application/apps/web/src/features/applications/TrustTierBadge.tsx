import { useEffect, useState } from "react";
import { Shield, ShieldCheck } from "lucide-react";
import type {
  ConversationReadTier,
  TrustTier,
} from "../../../../../packages/cognitive-app-sdk/src/protocol.js";
import { applicationCall } from "../../application-transport.js";
import { Button } from "../../components/ui/index.js";

export type TrustPolicyDto = Readonly<{
  appId: string;
  trustTier: TrustTier;
  conversationReadTier: ConversationReadTier;
  allowMemoryRead: boolean;
  revision: number;
  updatedAt?: string;
}>;

const CONVERSATION_TIER_LABELS: Record<ConversationReadTier, string> = {
  none: "禁止读取对话",
  "app-scoped": "仅本应用关联对话",
  project: "绑定项目内对话",
  all: "全部对话记忆（仅离线沙箱可用）",
};

/** Describe a cognitive app Trust-Tier for UI badges and explanations. */
export function describeTrustTier(tier: TrustTier): {
  readonly label: string;
  readonly summary: string;
} {
  if (tier === "air-gapped") {
    return {
      label: "完全离线隔离",
      summary: "无网络外发权限，可按授权读取深层上下文而不产生外泄路径。",
    };
  }
  return {
    label: "受控联网",
    summary: "应用可访问声明域名，受单向数据防火墙限制读取全量对话与记忆。",
  };
}

/** On-demand foreground editor for a cognitive app's Trust-Tier and privacy projection policy. */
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
          err instanceof Error ? err.message : "读取信任等级策略失败。",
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
      setStatusNote("已保存信任与隔离策略");
    } catch (err) {
      setErrorText(
        err instanceof Error ? err.message : "保存信任等级策略失败。",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="cognitive-app-manager-section"
      aria-label="信任等级与数据边界"
    >
      <div className="cognitive-app-manager-action-row">
        <h4>信任等级与数据边界</h4>
        <span className="trust-tier-badge" data-tier={effectiveTier}>
          {effectiveTier === "air-gapped" ? (
            <ShieldCheck size={13} aria-hidden="true" />
          ) : (
            <Shield size={13} aria-hidden="true" />
          )}
          <span>{tierInfo.label}</span>
        </span>
      </div>
      <p className="cognitive-app-manager-hint">{tierInfo.summary}</p>
      {loading && <p className="cognitive-app-manager-hint">正在读取策略…</p>}
      {policy && (
        <div className="trust-tier-controls">
          <label className="trust-tier-field">
            <span>对话读取范围</span>
            <select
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
            </select>
          </label>
          {effectiveTier === "air-gapped" && (
            <label className="trust-tier-checkbox">
              <input
                type="checkbox"
                checked={draftMemory}
                disabled={disabled || saving}
                onChange={(e) => setDraftMemory(e.target.checked)}
              />
              <span>允许在离线沙箱内读取长期认知记忆</span>
            </label>
          )}
          <div className="trust-tier-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={disabled || saving || !dirty}
              onClick={() => void savePolicy()}
            >
              {saving ? "保存中…" : "保存信任策略"}
            </Button>
            {statusNote && (
              <span className="cognitive-app-manager-hint">{statusNote}</span>
            )}
          </div>
        </div>
      )}
      {errorText && <p className="cognitive-app-manager-hint">{errorText}</p>}
    </section>
  );
}
