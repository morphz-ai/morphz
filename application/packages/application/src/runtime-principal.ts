import { createHash } from "node:crypto";
import { localAccess } from "../../core/src/model.js";

export const MORPHZ_SERVICE_PRINCIPAL = "morphz-service";

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Derive a compact 16-hex-char workspace tag from a Host namespace so two
 * workspaces pointing at the same Morphz Runtime never collide on owner/service
 * identities.
 */
export function workspaceNamespaceTag(namespace: string): string {
  return sha256Hex(namespace).slice(0, 16);
}

/**
 * Canonical Runtime Principal derivation for Host Platform subjects under
 * `trusted-gateway` mode:
 * - Host service: `morphz:service:<ns16>`
 * - Local workspace owner: `morphz:owner:<ns16>`
 * - Team workspace member: `morphz:member:<hash32>`
 */
export function deriveCollaboratorPrincipalId(
  namespace: string,
  platformPrincipalId: string,
): string {
  const digest = sha256Hex(`${namespace}:collab:${platformPrincipalId}`).slice(
    0,
    32,
  );
  return `morphz:collab:${digest}`;
}

export function deriveRuntimePrincipalId(
  namespace: string,
  platformPrincipalId: string,
): string {
  const nsTag = workspaceNamespaceTag(namespace);
  if (platformPrincipalId === MORPHZ_SERVICE_PRINCIPAL) {
    return `morphz:service:${nsTag}`;
  }
  if (platformPrincipalId === localAccess.principalId) {
    return `morphz:owner:${nsTag}`;
  }
  if (platformPrincipalId.startsWith("collab_")) {
    return deriveCollaboratorPrincipalId(namespace, platformPrincipalId);
  }
  if (platformPrincipalId.startsWith("shmem_")) {
    return deriveSharedPrincipalId(namespace, platformPrincipalId);
  }
  const digest = sha256Hex(`${namespace}:member:${platformPrincipalId}`).slice(
    0,
    32,
  );
  return `morphz:member:${digest}`;
}

/** Runtime Principal derivation for shared agent (`io.morphz.sharing`) member principals. */
export function deriveSharedPrincipalId(
  namespace: string,
  sharedMemberPrincipalId: string,
): string {
  const digest = sha256Hex(
    `${namespace}:shared:${sharedMemberPrincipalId}`,
  ).slice(0, 32);
  return `morphz:shared:${digest}`;
}

/** Reserved derivation for future Salon (`morphz.salon`) external 1v1 / group speaker principals. */
export function deriveExternalPeerPrincipalId(
  namespace: string,
  channel: string,
  externalAccountId: string,
  senderId: string,
): string {
  const digest = sha256Hex(
    `${namespace}:ext:${channel}:${externalAccountId}:${senderId}`,
  ).slice(0, 32);
  return `morphz:ext:${digest}`;
}

/** Reserved derivation for future channel group-level principals. */
export function deriveChannelGroupPrincipalId(
  namespace: string,
  channel: string,
  externalAccountId: string,
  groupId: string,
): string {
  const digest = sha256Hex(
    `${namespace}:group:${channel}:${externalAccountId}:${groupId}`,
  ).slice(0, 32);
  return `morphz:group:${digest}`;
}

export function isMorphzRuntimePrincipalId(value: string): boolean {
  return /^morphz:(owner|service|member|collab|shared|ext|group):[0-9a-f]{16,32}$/.test(
    value,
  );
}

export const LEGACY_PERSONAL_RUNTIME_PRINCIPALS: ReadonlySet<string> = new Set([
  "host-local-operator",
  "principal-default",
]);

export function legacyMwRuntimePrincipalId(
  namespace: string,
  platformPrincipalId: string,
): string {
  return `mw-${sha256Hex(`${namespace}:${platformPrincipalId}`)}`;
}

export function runtimeRootPrincipalMatchesAuthor(options: {
  namespace: string;
  usesTrustedGateway: boolean;
  isTeamWorkspace: boolean;
  authorPrincipalId: string;
  eventPrincipalId: string | undefined;
}): boolean {
  if (!options.usesTrustedGateway) return true;
  const canonical = deriveRuntimePrincipalId(
    options.namespace,
    options.authorPrincipalId,
  );
  if (options.eventPrincipalId === canonical) return true;
  if (
    !options.isTeamWorkspace &&
    options.authorPrincipalId === localAccess.principalId &&
    typeof options.eventPrincipalId === "string"
  ) {
    if (LEGACY_PERSONAL_RUNTIME_PRINCIPALS.has(options.eventPrincipalId)) {
      return true;
    }
    if (
      options.eventPrincipalId ===
      legacyMwRuntimePrincipalId(options.namespace, options.authorPrincipalId)
    ) {
      return true;
    }
  }
  return false;
}
