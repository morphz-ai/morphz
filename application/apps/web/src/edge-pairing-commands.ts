import { t } from "./i18n/index.js";

export type EdgePairingResult = {
  code: string;
  expiresAt: string;
  serverUrl: string;
  agentId: string;
  installScriptUrl?: string;
  installCommand?: string;
  foregroundCommand?: string;
  cliCommand?: string;
};

export type EdgeCommandOptions = {
  nodeName?: string;
  workspace?: string;
  foreground?: boolean;
};

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function sanitizePairingOption(value: string, maxLength: number): string {
  return value.replaceAll(/[\r\n\0]/gu, "").trim().slice(0, maxLength);
}

export function buildLocalServerUrlPreview(
  hostInput: string,
  port?: number | null,
): string {
  const trimmed = hostInput.trim();
  if (!trimmed || /[\s\r\n\0]/u.test(trimmed)) return "";
  let candidate = trimmed;
  if (!/^https?:\/\//iu.test(candidate)) {
    if (candidate.includes("://") || candidate.includes("/")) return "";
    const hasExplicitPort = /(?:\]|[^:]):[1-9]\d{0,4}$/u.test(candidate);
    if (!hasExplicitPort) {
      if (!port || !Number.isInteger(port) || port < 1 || port > 65535) {
        return "";
      }
      candidate = `http://${candidate}:${port}`;
    } else {
      candidate = `http://${candidate}`;
    }
  }
  try {
    const parsed = new URL(candidate);
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !parsed.hostname
    ) {
      return "";
    }
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    return cleanPath ? `${parsed.origin}${cleanPath}` : parsed.origin;
  } catch {
    return "";
  }
}

export function deriveInstallScriptUrl(serverUrl?: string): string {
  const trimmed = serverUrl?.trim() ?? "";
  if (!trimmed) return "";
  try {
    return `${new URL(trimmed).origin}/edge/install`;
  } catch {
    return "";
  }
}

export function buildEdgeInstallCommand(
  installScriptUrl: string,
  serverUrl: string,
  pairingCode: string,
  options?: EdgeCommandOptions,
): string {
  const parts = [
    `curl -fsSL ${shellQuote(installScriptUrl)} | sh -s --`,
    `--server-url ${shellQuote(serverUrl)}`,
    `--code ${shellQuote(pairingCode)}`,
  ];
  if (options?.nodeName) parts.push(`--name ${shellQuote(options.nodeName)}`);
  if (options?.workspace) {
    parts.push(`--workspace ${shellQuote(options.workspace)}`);
  }
  if (options?.foreground) parts.push("--foreground");
  return parts.join(" ");
}

export function buildEdgeCliCommand(
  serverUrl: string,
  pairingCode: string,
  options?: Omit<EdgeCommandOptions, "foreground">,
): string {
  const nameArg = options?.nodeName
    ? shellQuote(options.nodeName)
    : '"$(hostname -s)"';
  const wsArg = options?.workspace
    ? ` --workspace ${shellQuote(options.workspace)}`
    : "";
  return `morphz-edge pair --server-url ${shellQuote(serverUrl)} --pairing-code ${shellQuote(pairingCode)} --node-name ${nameArg} && morphz-edge${wsArg} run --target-name ${nameArg}`;
}

export function resolveEdgePairingCommands(
  pairing: EdgePairingResult | null,
  options: { nodeName: string; workspace: string },
): {
  installCommand: string;
  foregroundCommand: string;
  cliCommand: string;
} {
  if (!pairing) {
    return { installCommand: "", foregroundCommand: "", cliCommand: "" };
  }

  const nodeName = sanitizePairingOption(options.nodeName, 100);
  const workspace = sanitizePairingOption(options.workspace, 512);
  const cmdOptions: EdgeCommandOptions = {
    ...(nodeName ? { nodeName } : {}),
    ...(workspace ? { workspace } : {}),
  };

  const code = pairing.code?.trim() || "";
  const serverUrl = pairing.serverUrl?.trim() || "";
  const installScriptUrl =
    pairing.installScriptUrl?.trim() || deriveInstallScriptUrl(serverUrl);

  const installCommand =
    code && serverUrl && installScriptUrl
      ? buildEdgeInstallCommand(installScriptUrl, serverUrl, code, cmdOptions)
      : pairing.installCommand ?? "";

  const foregroundCommand =
    code && serverUrl && installScriptUrl
      ? buildEdgeInstallCommand(installScriptUrl, serverUrl, code, {
          ...cmdOptions,
          foreground: true,
        })
      : pairing.foregroundCommand ?? "";

  const cliCommand =
    code && serverUrl
      ? buildEdgeCliCommand(serverUrl, code, cmdOptions)
      : pairing.cliCommand ?? "";

  return { installCommand, foregroundCommand, cliCommand };
}

export function formatPairingCountdown(
  expiresAt: string,
  nowMs: number,
): {
  expired: boolean;
  text: string;
} {
  const target = Date.parse(expiresAt);
  if (!Number.isFinite(target)) {
    return { expired: false, text: t("common_a.edgePairing.validTenMinutes") };
  }
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (diffSec <= 0) {
    return { expired: true, text: t("common_a.edgePairing.expired") };
  }
  const min = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  return {
    expired: false,
    text: t("common_a.edgePairing.expiresIn", {
      time: `${min}:${String(sec).padStart(2, "0")}`,
    }),
  };
}
