import type {
  SecretBackendStatus,
  SecretKind,
  SecretScopeKind,
} from "../../../../../packages/core/src/keychain.js";

export function secretScopeLabel(scopeKind: SecretScopeKind): string {
  switch (scopeKind) {
    case "runtime":
      return "全局运行时";
    case "context":
      return "当前项目";
    case "session":
      return "当前会话";
    case "objective":
      return "指定目标";
    case "execution_target":
      return "执行节点";
  }
}

export function secretScopeShortLabel(scopeKind: SecretScopeKind): string {
  switch (scopeKind) {
    case "runtime":
      return "全局";
    case "context":
      return "项目";
    case "session":
      return "会话";
    case "objective":
      return "目标";
    case "execution_target":
      return "节点";
  }
}

export function secretScopeDeleteImpact(scopeKind: SecretScopeKind): string {
  switch (scopeKind) {
    case "runtime":
      return "此密钥为全局运行时作用域，删除后所有会话和项目都将无法继续引用它。";
    case "context":
      return "此密钥绑定在项目作用域，删除后该项目下的相关会话将无法继续引用它。";
    case "session":
      return "此密钥绑定在单个会话作用域，删除后该会话中的后续命令将无法继续引用它。";
    case "objective":
      return "此密钥绑定在特定目标作用域，删除后该目标的后续执行将无法继续引用它。";
    case "execution_target":
      return "此密钥绑定在执行节点作用域，删除后该节点上的后续执行将无法继续引用它。";
  }
}

export function secretKindLabel(kind?: SecretKind | string | null): string {
  switch (kind) {
    case "api_key":
      return "API 密钥";
    case "password":
      return "密码";
    case "token":
      return "访问令牌";
    case "private_key":
      return "私钥";
    case "other":
      return "机密凭据";
    default:
      return "密钥";
  }
}

export function secretBackendLabel(backendId: string): string {
  switch (backendId) {
    case "macos_keychain":
      return "macOS 钥匙串";
    case "windows_credential_manager":
      return "Windows 凭据管理器";
    case "secret_service":
      return "Linux Secret Service";
    case "morphz_env_file":
      return "受保护环境文件";
    default:
      return backendId;
  }
}

export function writableBackends(
  backends: readonly SecretBackendStatus[],
): SecretBackendStatus[] {
  return backends.filter(
    (backend) => backend.available !== false && backend.writable !== false,
  );
}

export function formatSecretTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
