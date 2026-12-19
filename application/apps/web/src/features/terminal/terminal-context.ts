import type { ApplicationInstance } from "../../../../../packages/core/src/applications.js";
import { t } from "../../i18n/index.js";

export type TerminalContext = {
  instanceId: string;
  projectId: string;
  conversationId?: string;
  terminalId: string;
  title: string;
};

/** Display-only metadata, never authority or terminal screen content. The
 * submit boundary freezes the actual selected instance's terminal ID. */
export function composerTerminalContext(
  instance: ApplicationInstance | undefined,
  projectId: string,
  conversationId: string | undefined,
  observed: TerminalContext | null,
) {
  if (instance?.applicationId !== "morphz.terminal") return null;
  const id =
    typeof instance.state.terminalId === "string"
      ? instance.state.terminalId
      : null;
  const title =
    id &&
    observed?.terminalId === id &&
    observed.instanceId === instance.id &&
    observed.projectId === projectId &&
    observed.conversationId === conversationId
      ? observed.title
      : undefined;
  return {
    label:
      title ||
      (id ? t("code.terminal.contextActive") : t("code.terminal.contextEmpty")),
    description: id
      ? t("code.terminal.contextBoundDesc", { id })
      : t("code.terminal.contextEmptyDesc"),
  };
}
