import type { InspectorPanelContribution } from "../../host/inspector-contributions.js";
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
    label: "工作区",
    tooltip: "查看当前工作区变更与文件树",
    icon: "layers",
    order: 25,
    ...(dirtyCount > 0 ? { badgeCount: dirtyCount } : {}),
    render: () => <CodeInspectorPanel controller={options.controller} />,
  };
}
