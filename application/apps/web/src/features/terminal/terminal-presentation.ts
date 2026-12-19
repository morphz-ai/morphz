import type {
  TerminalRecord,
  TerminalView,
} from "../../../../../packages/core/src/terminal.js";
import { t } from "../../i18n/index.js";

function getStateLabel(status: TerminalRecord["status"]): string {
  switch (status) {
    case "starting":
      return t("code.terminal.state.starting");
    case "open":
      return t("code.terminal.state.open");
    case "exited":
      return t("code.terminal.state.exited");
    case "closed":
      return t("code.terminal.state.closed");
    case "lost":
      return t("code.terminal.state.lost");
  }
}

/** Low-frequency metadata belongs to the actual session, not a persistent
 * status row. Initial cwd is never represented as the shell's current cwd. */
export function terminalSessionDescription(
  record: TerminalRecord,
  online: boolean,
) {
  const sandbox =
    record.sandbox_status === "enforced"
      ? t("code.terminal.meta.sandboxEnforced")
      : record.sandbox_status === "disabled"
        ? t("code.terminal.meta.sandboxDisabled")
        : t("code.terminal.meta.sandboxUnknown");
  const network = record.network_enabled
    ? t("code.terminal.meta.networkAllowed")
    : t("code.terminal.meta.networkRestricted");
  return [
    record.title,
    online ? getStateLabel(record.status) : t("code.terminal.state.unknown"),
    t("code.terminal.meta.cwd", { cwd: record.cwd }),
    t("code.terminal.meta.shell", { shell: record.shell }),
    t("code.terminal.meta.target", { target: record.target_id }),
    t("code.terminal.meta.accessAndNetwork", { sandbox, network }),
    `${record.cols}×${record.rows}`,
    ...(record.exit_code !== null
      ? [t("code.terminal.meta.exitCode", { code: record.exit_code })]
      : []),
  ].join("\n");
}

/** One truthful connection/read-only notice. Never repeat the same failure
 * as offline, checkpoint, connection and footer messages simultaneously. */
export function terminalConnectionNotice(
  online: boolean,
  error: string,
  terminal: TerminalRecord | undefined,
  view: TerminalView | null,
) {
  if (!online) return t("code.terminal.notice.offline");
  if (error) return t("code.terminal.notice.error", { error });
  if (!terminal) return null;
  if (["lost", "exited", "closed"].includes(terminal.status)) {
    const exit =
      terminal.exit_code !== null
        ? t("code.terminal.notice.exitCode", { code: terminal.exit_code })
        : "";
    const lastScreen = view?.screen ? t("code.terminal.notice.lastScreen") : "";
    return t("code.terminal.notice.ended", {
      state: getStateLabel(terminal.status),
      exit,
      lastScreen,
    });
  }
  if (!view) return null;
  if (view.checkpoint || !view.connected)
    return t("code.terminal.notice.disconnected");
  if (!view.input_supported)
    return t("code.terminal.notice.inputUnsupported");
  return null;
}
