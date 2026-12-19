import type { InspectorPanelContribution } from "../../host/inspector-contributions.js";
import { t } from "../../i18n/index.js";
import { CodeInspectorPanel } from "./CodeInspectorPanel.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

export const CODE_INSPECTOR_PANEL_ID = "code-workspace";

export function createCodeInspectorContribution(options: {
  controller: CodeWorkspaceController;
}): InspectorPanelContribution {
  const dirtyCount = options.controller.gitStatus?.entries.length ?? 0;
  return {
    id: CODE_INSPECTOR_PANEL_ID,
    appId: "morphz.code",
    label: t("code.inspectorContribution.label"),
    tooltip: t("code.inspectorContribution.tooltip"),
    icon: "layers",
    order: 25,
    ...(dirtyCount > 0 ? { badgeCount: dirtyCount } : {}),
    render: () => <CodeInspectorPanel controller={options.controller} />,
  };
}
