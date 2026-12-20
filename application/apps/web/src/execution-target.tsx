import { AppWindow, Cloud, Monitor, Server, Smartphone } from "lucide-react";
import type {
  ExecutionSnapshot,
  ExecutionTargetSummary,
} from "../../../packages/core/src/execution.js";
import { t } from "./i18n/index.js";

function isHexContainerId(value: string) {
  const trimmed = value.trim();
  return /^[0-9a-f]{12,64}$/iu.test(trimmed);
}

const stripLegacyLocalPrefix = (value: string) =>
  value.replace(/^本机\s*·\s*/u, "").trim() || value;

export function isCloudSandboxTargetSummary(
  target?: ExecutionTargetSummary | null,
) {
  if (!target) return false;
  const trimmed = target.name.trim();
  return (
    target.kind === "managed_cloud_worker" ||
    trimmed === "Cloud Sandbox" ||
    (target.workspace_root === "/workspace" &&
      (trimmed === "Edge Workspace" || isHexContainerId(trimmed)))
  );
}

export function executionTargetLabel(target?: ExecutionTargetSummary | null) {
  if (!target) return "";
  if (target.id.startsWith("browser-edge-"))
    return target.name === "Browser" ? t("execution.target.browser") : target.name;
  if (
    target.kind === "in_process_local" ||
    (!target.kind && target.id === "local")
  ) {
    return t("execution.target.local");
  }
  if (isCloudSandboxTargetSummary(target)) {
    return t("execution.target.cloudSandbox");
  }
  if (target.kind === "edge_node") {
    const cleaned = stripLegacyLocalPrefix(target.name.trim());
    return cleaned && cleaned !== "Edge Workspace" ? cleaned : target.id;
  }
  const trimmed = target.name.trim();
  return trimmed || target.id;
}

export function executionTargetKindLabel(
  target?: ExecutionTargetSummary | null,
) {
  if (!target) return t("execution.target.node");
  if (target.id.startsWith("browser-edge-")) return t("execution.target.browser");
  if (
    target.kind === "in_process_local" ||
    (!target.kind && target.id === "local")
  ) {
    return t("execution.target.localEnv");
  }
  if (isCloudSandboxTargetSummary(target)) {
    return t("execution.target.cloudSandbox");
  }
  if (target.kind === "edge_node") return t("execution.target.edgeNode");
  if (target.kind === "managed_ssh") return t("execution.target.managedSsh");
  return t("execution.target.node");
}

export function executionTargetDescription(
  target?: ExecutionTargetSummary | null,
) {
  if (!target) return undefined;
  const label = executionTargetLabel(target);
  const kindLabel = executionTargetKindLabel(target);
  const parts = [t("execution.target.descNode", { label, kind: kindLabel })];
  if (target.workspace_root?.trim()) {
    parts.push(
      t("execution.target.descWorkspace", {
        path: target.workspace_root.trim(),
      }),
    );
  }
  if (target.id && target.id !== label) {
    parts.push(target.id);
  }
  return parts.join(" · ");
}

export function executionJobTarget(
  job: ExecutionSnapshot["jobs"][number],
): ExecutionTargetSummary | null {
  if (job.tool_name === "morphz_platform" || job.tool_name === "context_tx") {
    return null;
  }
  if (job.execution_target) {
    return job.execution_target;
  }
  const targetId = job.target_id?.trim();
  if (!targetId) return null;
  return {
    id: targetId,
    kind: targetId === "local" ? "in_process_local" : null,
    name: targetId,
  };
}

export function ExecutionTargetIcon({
  target,
  size = 12,
}: {
  target?: ExecutionTargetSummary | null;
  size?: number;
}) {
  if (target?.id.startsWith("browser-edge-"))
    return <AppWindow size={size} aria-hidden="true" />;
  if (
    target?.id.startsWith("mobile-ios-") ||
    target?.id.startsWith("mobile-android-")
  ) {
    return <Smartphone size={size} aria-hidden="true" />;
  }
  if (isCloudSandboxTargetSummary(target)) {
    return <Cloud size={size} aria-hidden="true" />;
  }
  if (target?.kind === "managed_ssh") {
    return <Server size={size} aria-hidden="true" />;
  }
  return <Monitor size={size} aria-hidden="true" />;
}
