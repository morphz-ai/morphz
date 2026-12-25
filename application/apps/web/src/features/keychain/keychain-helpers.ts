import type {
  SecretBackendStatus,
  SecretKind,
  SecretScopeKind,
} from "../../../../../packages/core/src/keychain.js";
import { t } from "../../i18n/index.js";

export function secretScopeLabel(scopeKind: SecretScopeKind): string {
  switch (scopeKind) {
    case "runtime":
      return t("keychain.scope.runtime");
    case "context":
      return t("keychain.scope.context");
    case "session":
      return t("keychain.scope.session");
    case "objective":
      return t("keychain.scope.objective");
    case "execution_target":
      return t("keychain.scope.execution_target");
  }
}

export function secretScopeShortLabel(scopeKind: SecretScopeKind): string {
  switch (scopeKind) {
    case "runtime":
      return t("keychain.scopeShort.runtime");
    case "context":
      return t("keychain.scopeShort.context");
    case "session":
      return t("keychain.scopeShort.session");
    case "objective":
      return t("keychain.scopeShort.objective");
    case "execution_target":
      return t("keychain.scopeShort.execution_target");
  }
}

export function secretScopeDeleteImpact(scopeKind: SecretScopeKind): string {
  switch (scopeKind) {
    case "runtime":
      return t("keychain.scopeDeleteImpact.runtime");
    case "context":
      return t("keychain.scopeDeleteImpact.context");
    case "session":
      return t("keychain.scopeDeleteImpact.session");
    case "objective":
      return t("keychain.scopeDeleteImpact.objective");
    case "execution_target":
      return t("keychain.scopeDeleteImpact.execution_target");
  }
}

export function secretKindLabel(kind?: SecretKind | string | null): string {
  switch (kind) {
    case "api_key":
      return t("keychain.kind.api_key");
    case "password":
      return t("keychain.kind.password");
    case "token":
      return t("keychain.kind.token");
    case "private_key":
      return t("keychain.kind.private_key");
    case "other":
      return t("keychain.kind.other");
    default:
      return t("keychain.kind.default");
  }
}

export function secretBackendLabel(backendId: string): string {
  switch (backendId) {
    case "macos_keychain":
      return t("keychain.backend.macos_keychain");
    case "windows_credential_manager":
      return t("keychain.backend.windows_credential_manager");
    case "secret_service":
      return "Linux Secret Service";
    case "morphz_env_file":
      return t("keychain.backend.morphz_env_file");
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
