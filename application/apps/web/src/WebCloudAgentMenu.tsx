import { useEffect, useState } from "react";
import { Bot, Check, ExternalLink, Settings2 } from "lucide-react";
import { ComposerOptions } from "./ComposerOptions.js";
import {
  buildWorkspaceAgentHref,
  readWorkspaceAgentMeta,
  scopeCloudFetch,
} from "./cloud-workspace-agent.js";
import type { CloudAgentListResponse, CloudAgentSummary } from "./desktop.js";
import { Button, FieldError } from "./components/ui/index.js";

function sourceKindLabel(agent: CloudAgentSummary): string {
  return agent.sourceKind === "local_imported" ? "本机迁入" : "云端";
}

function statusLabel(status?: string): string {
  if (status === "running") return "在线";
  if (status === "stopped" || status === "parked") return "休眠";
  if (status === "error") return "异常";
  return status || "就绪";
}

export function WebCloudAgentMenu({
  enabled,
  onOpenSettings,
}: {
  enabled: boolean;
  onOpenSettings: () => void;
}) {
  const isDesktop =
    typeof window !== "undefined" && Boolean(window.morphzDesktop?.application);
  const [agents, setAgents] = useState<CloudAgentSummary[]>([]);
  const [defaultAgentId, setDefaultAgentId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!enabled || isDesktop) return;
    const controller = new AbortController();
    void scopeCloudFetch("/api/cloud/agents", {
      method: "GET",
      credentials: "same-origin",
      redirect: "error",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as CloudAgentListResponse;
      })
      .then((data) => {
        if (controller.signal.aborted || !data) return;
        setAgents(Array.isArray(data.agents) ? data.agents : []);
        setDefaultAgentId(
          typeof data.defaultAgentId === "string" ? data.defaultAgentId : null,
        );
        setLoaded(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setError("未能获取智能体列表。");
        }
      });
    return () => controller.abort();
  }, [enabled, isDesktop]);

  if (!enabled || isDesktop || !loaded || agents.length < 2) {
    return null;
  }

  const meta = readWorkspaceAgentMeta();
  const basePath = meta?.basePath ?? "/";
  const currentAgentId =
    meta?.agentId ??
    defaultAgentId ??
    agents.find((item) => item.isDefault)?.agentId ??
    agents[0]!.agentId;
  const currentAgent =
    agents.find((item) => item.agentId === currentAgentId) ?? agents[0]!;
  const triggerLabel = currentAgent.title || currentAgent.agentId;

  return (
    <ComposerOptions
      label={triggerLabel}
      triggerTitle={`当前云端 Agent：${triggerLabel}`}
      menuLabel="切换云端 Agent"
      below
      triggerClassName="icon-button desktop-cloud-trigger"
      triggerIcon={<Bot size={17} strokeWidth={1.85} aria-hidden="true" />}
      menuClassName="desktop-cloud-menu"
      options={[]}
      onOpenChange={(open) => {
        if (open) {
          setError("");
          void scopeCloudFetch("/api/cloud/agents", {
            method: "GET",
            credentials: "same-origin",
            redirect: "error",
          })
            .then(async (res) => {
              if (!res.ok) return null;
              return (await res.json()) as CloudAgentListResponse;
            })
            .then((data) => {
              if (!data) return;
              setAgents(Array.isArray(data.agents) ? data.agents : []);
              if (typeof data.defaultAgentId === "string") {
                setDefaultAgentId(data.defaultAgentId);
              }
            })
            .catch(() => {});
        }
      }}
      content={(close) => (
        <div className="desktop-cloud-panel">
          <div className="desktop-cloud-header">
            <span className="desktop-cloud-title">我的云端 Agents</span>
          </div>
          <div
            className="desktop-cloud-modes"
            role="radiogroup"
            aria-label="选择云端 Agent"
          >
            {agents.map((agent) => {
              const checked = agent.agentId === currentAgentId;
              const href = buildWorkspaceAgentHref(agent.agentId, basePath);
              return (
                <div
                  key={agent.agentId}
                  className="desktop-cloud-mode-row"
                  data-checked={checked ? "true" : undefined}
                >
                  <Button
                    unstyled
                    role="radio"
                    aria-checked={checked}
                    className="desktop-cloud-mode-option"
                    onClick={() => {
                      close();
                      if (!checked) {
                        window.location.assign(href);
                      }
                    }}
                  >
                    <Bot
                      size={15}
                      strokeWidth={1.85}
                      className="desktop-cloud-mode-icon shrink-0"
                      aria-hidden="true"
                    />
                    <span className="desktop-cloud-mode-copy">
                      <strong>{agent.title || agent.agentId}</strong>
                      <small>
                        {sourceKindLabel(agent)} · {statusLabel(agent.status)}
                      </small>
                    </span>
                    {checked && (
                      <Check
                        size={14}
                        strokeWidth={2.2}
                        className="desktop-cloud-mode-check shrink-0"
                        aria-hidden="true"
                      />
                    )}
                  </Button>
                  <div className="desktop-cloud-row-trailing">
                    <Button
                      unstyled
                      className="desktop-cloud-logout-trigger"
                      aria-label={`在新标签页打开 ${agent.title || agent.agentId}`}
                      title="在新标签页打开"
                      onClick={() => {
                        window.open(href, "_blank", "noopener,noreferrer");
                      }}
                    >
                      <ExternalLink
                        size={13}
                        strokeWidth={1.85}
                        aria-hidden="true"
                      />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
          {error && <FieldError>{error}</FieldError>}
          <div className="desktop-cloud-divider" role="separator" />
          <Button
            unstyled
            className="desktop-cloud-action"
            onClick={() => {
              close();
              onOpenSettings();
            }}
          >
            <Settings2
              size={14}
              strokeWidth={1.85}
              className="desktop-cloud-action-icon"
              aria-hidden="true"
            />
            <span className="desktop-cloud-action-label">管理云端 Agents</span>
          </Button>
        </div>
      )}
    />
  );
}
