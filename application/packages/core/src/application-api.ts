// Logical application operations. No HTTP, Electron, filesystem or credentials.
// Both hosts call the same business layer; only their transport adapters differ.
import { z } from "zod";
import type { CognitiveAppMethod } from "./cognitive-app-api.js";
import { cognitiveAppViewApplicationMethods } from "./cognitive-app-view-methods.js";

/** Exact public facade ingress. Host-only capabilities never enter this map. */
export const cognitiveAppApplicationMethods = [
  "cognitive-apps.list",
  "cognitive-apps.describe",
  "cognitive-apps.install",
  "cognitive-apps.grant",
  "cognitive-apps.connect",
  "cognitive-apps.connection-state",
  "cognitive-apps.invoke",
  "cognitive-apps.read-object",
  "cognitive-apps.command-status",
  "cognitive-apps.recover",
  "cognitive-apps.uninstall",
] as const;
export const cognitiveAppApplicationRoutes = Object.freeze({
  "cognitive-apps.list": {
    method: "list",
    path: "/api/platform/cognitive-apps/list",
  },
  "cognitive-apps.describe": {
    method: "describe",
    path: "/api/platform/cognitive-apps/describe",
  },
  "cognitive-apps.install": {
    method: "install",
    path: "/api/platform/cognitive-apps/install",
  },
  "cognitive-apps.grant": {
    method: "grant",
    path: "/api/platform/cognitive-apps/grant",
  },
  "cognitive-apps.connect": {
    method: "connect",
    path: "/api/platform/cognitive-apps/connect",
  },
  "cognitive-apps.connection-state": {
    method: "connectionState",
    path: "/api/platform/cognitive-apps/connection-state",
  },
  "cognitive-apps.invoke": {
    method: "invoke",
    path: "/api/platform/cognitive-apps/invoke",
  },
  "cognitive-apps.read-object": {
    method: "readObject",
    path: "/api/platform/cognitive-apps/read-object",
  },
  "cognitive-apps.command-status": {
    method: "commandStatus",
    path: "/api/platform/cognitive-apps/command-status",
  },
  "cognitive-apps.recover": {
    method: "recover",
    path: "/api/platform/cognitive-apps/recover",
  },
  "cognitive-apps.uninstall": {
    method: "uninstall",
    path: "/api/platform/cognitive-apps/uninstall",
  },
} as const satisfies Record<
  (typeof cognitiveAppApplicationMethods)[number],
  { method: CognitiveAppMethod; path: string }
>);
for (const route of Object.values(cognitiveAppApplicationRoutes))
  Object.freeze(route);
export function cognitiveAppApplicationRoute(method: string) {
  return Object.hasOwn(cognitiveAppApplicationRoutes, method)
    ? cognitiveAppApplicationRoutes[
        method as keyof typeof cognitiveAppApplicationRoutes
      ]
    : null;
}

/** Invalidation metadata, never permission grants or Client-owned revisions. */
export const navigationRevisionsSchema = z.object({
  projects: z.number().int().nonnegative(),
  conversations: z.number().int().nonnegative(),
  tasks: z.number().int().nonnegative(),
  access: z.number().int().nonnegative(),
  channels: z.number().int().nonnegative().optional(),
  content: z.number().int().nonnegative().optional(),
});
export type NavigationRevisions = z.infer<typeof navigationRevisionsSchema>;
export const runtimeNavigationRequestSchema = z
  .object({
    projectId: z.string().min(1).optional(),
    conversationId: z.string().min(1).optional(),
    /** Explicit read-only refresh only; routine navigation polling omits it. */
    refreshActivity: z.boolean().optional(),
    activityCursor: z.string().min(1).max(128).optional(),
    /** Explicit one-page demand; never a background navigation flag. */
    loadMoreApprovals: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) => !value.activityCursor || value.refreshActivity === true,
    "活动续页缺少读取请求。",
  )
  .refine(
    (value) => !!value.projectId === !!value.conversationId,
    "对话范围参数不完整。",
  );

export {
  appPrivateStoreApplicationRoutes,
  cognitiveAppSdkApplicationRoutes,
  sharingApplicationRoutes,
} from "./sharing.js";
export const applicationMethods = [
  ...cognitiveAppApplicationMethods,
  ...cognitiveAppViewApplicationMethods,
  "platform.bootstrap",
  "profile.read",
  "web-search-settings.read",
  "web-search-settings.update",
  "profile.update",
  "profile.avatar.set",
  "profile.avatar.clear",
  "profile.avatar.read",
  "runtime.snapshot",
  "runtime.navigation",
  "connection.check",
  "connection.configure",
  "login",
  "logout",
  "bookmarks.list",
  "bookmarks.command",
  "apps.list",
  "apps.install",
  "apps.uninstall",
  "app-views.list",
  "app-views.launch",
  "app-views.save",
  "app-views.close",
  "spaces.ensure",
  "platform.whoami",
  "collaborators.list",
  "collaborators.create",
  "collaborators.update",
  "collaborators.revoke",
  "collaborators.invocations.list",
  "collaborators.invocations.cancel",
  "collaborators.invoke",
  "collaborators.sessions.list",
  "collaborators.bridge.status",
  "api-tokens.list",
  "api-tokens.create",
  "api-tokens.revoke",
  "projects.list",
  "projects.get",
  "projects.overview",
  "projects.understanding",
  "projects.create",
  "projects.rename",
  "projects.update",
  "projects.state",
  "projects.app-links.list",
  "projects.app-links.upsert",
  "projects.app-links.remove",
  "conversations.list",
  "conversations.navigation",
  "conversations.update",
  "conversations.history",
  "conversations.search",
  "discussions.list",
  "discussions.read",
  "discussions.history",
  "discussions.message",
  "tasks.list",
  "tasks.counts",
  "tasks.get",
  "tasks.create",
  "tasks.version",
  "tasks.versions",
  "tasks.revise",
  "tasks.respond",
  "tasks.comment",
  "tasks.deliver",
  "tasks.review",
  "tasks.responses",
  "tasks.run-trace",
  "tasks.complete",
  "tasks.run-request",
  "tasks.order",
  "tasks.reorder",
  "tasks.reorder-selection",
  "content.list",
  "references.source",
  "references.more",
  "content.deliveries",
  "content.counts",
  "content.get",
  "content.resolve",
  "content.move",
  "content.move-new-project",
  "content.archive",
  "content.unarchive",
  "content.pin",
  "content.star",
  "content.tags.list",
  "content.tags.update",
  "content.purge",
  "content.storage-candidates",
  "content.import-attachment",
  "content.graph",
  "work.link",
  "work.update-relation",
  "work.unlink",
  "work.relations",
  "objects.read",
  "objects.rename",
  "objects.annotations",
  "objects.annotate",
  "documents.read",
  "objects.versions",
  "documents.create",
  "documents.import",
  "documents.revise",
  "images.create",
  "images.revise",
  "interactive.create",
  "interactive.revise",
  "interactive.rows",
  "interactive.patch",
  "scripts.read",
  "scripts.editor.head",
  "scripts.editor.page",
  "scripts.editor.detail",
  "scripts.snapshot",
  "scripts.items",
  "scripts.item",
  "scripts.create",
  "scripts.update",
  "scripts.rename",
  "scripts.item.create",
  "scripts.item.revise",
  "scripts.item.restore",
  "scripts.item.workflow",
  "scripts.review.change",
  "scripts.candidate.decide",
  "scripts.export.record",
  "platform.message",
  "input.send",
  "input.cancel",
  "search",
  "local-files.read",
  "directories.scope",
  "directories.list",
  "directories.revoke",
  "local-files.revoke",
  "local-documents.open-by-id",
  "local-documents.open-authorized-path",
  "local-documents.list-directory",
  "local-documents.write",
  "local-documents.rebind-confirm",
  "local-documents.list-library",
  "local-documents.list-recent",
  "local-documents.update",
  "local-documents.remove-from-library",
  "local-documents.tags.list",
  "local-documents.tags.set",
  "local-documents.marks.list",
  "local-documents.marks.add",
  "local-documents.marks.update",
  "local-documents.marks.delete",
  "local-documents.marks.restore",
  "local-documents.promote",
  "local-documents.watch",
  "local-documents.unwatch",
  "local-documents.events",
  "models",
  "model-settings.read",
  "model-settings.update",
  "composer-preferences.read",
  "composer-preferences.update",
  "principal-authority.read",
  "principal-authority.update-policy",
  "principal-authority.leases.list",
  "principal-authority.leases.revoke",
  "principal-authority.leases.revoke-all",
  "principal-authority.directories.revoke",
  "session-permissions.read",
  "session-permissions.update",
  "session-execution-target.rename",
  "session-evaluation.read",
  "session-evaluation.update",
  "session-context-budget.read",
  "session-context-budget.update",
  "asset.add",
  "attachment.add",
  "pdf.import",
  "reader.import",
  "reader.book",
  "reader.read",
  "reader.contents",
  "reader.state",
  "reader.marks",
  "reader.command",
  "reader.ocr",
  "execution.snapshot",
  "session-files.read",
  "user-input.read",
  "terminal.catalog",
  "terminal.read",
  "terminal.command",
  "terminal.open",
  "execution.result",
  "execution.request",
  "execution.approval",
  "execution.control",
  "execution.computer",
  "objective.read",
  "objective.control",
  "routines.invoke",
  "schedule.control",
  "task.snapshot",
  "task.run-history",
  "task.run-status",
  "task.control",
  "speech.status",
  "speech.transcribe",
  "speech.stream",
  "speech.synthesize",
  "notifications.read",
  "notifications.control",
  "browser.register",
  "browser.exchange",
  "channels.catalog",
  "channels.list",
  "channels.get",
  "channels.update",
  "channels.delete",
  "channels.claim.manual",
  "channels.claim.regenerate",
  "channels.login.start",
  "channels.login.get",
  "channels.login.verify-code",
  "channels.login.cancel",
  "channels.deliveries.list",
  "channels.deliveries.retry",
  "monitor.read",
  "monitor.control",
  "cognition.read",
  "cognition.frame",
  "cognition.search",
  "cognition.mutate",
  "workspace-code.list-dir",
  "workspace-code.read-file",
  "workspace-code.write-file",
  "workspace-code.git-status",
  "workspace-code.git-diff",
  "workspace-code.list-worktrees",
  "workspace-code.list-workspaces",
  "workspace-code.promote-to-project",
  "workspace-code.create-worktree",
  "workspace-code.remove-worktree",
  "workspace-code.list-turn-checkpoints",
  "workspace-code.turn-diff-files",
  "workspace-code.rewind-turn",
  "workspace-code.undo-rewind",
  "workspace-code.revert-file",
  "workspace-code.revert-hunk",
  "workspace-code.detect-verify-commands",
  "workspace-code.run-verify-command",
  "workspace-code.cleanup-checkpoints",
  "app-private-store.get",
  "app-private-store.set",
  "app-private-store.remove",
  "app-private-store.list",
  "cognitive-app-sdk.trust-policy.get",
  "cognitive-app-sdk.trust-policy.set",
  "cognitive-app-sdk.privacy-projection.read",
  "cognitive-app-sdk.async-jobs.list",
  "cognitive-app-sdk.async-jobs.cancel",
  "cognitive-app-sdk.transport-config.get",
  "cognitive-app-sdk.transport-config.set",
  "cognitive-app-sdk.package.install",
  "cognitive-app-sdk.oauth.start",
  "cognitive-app-sdk.oauth.complete",
  "cognitive-app-sdk.oauth.status",
  "sharing.members.list",
  "sharing.members.create",
  "sharing.members.update",
  "sharing.members.pause",
  "sharing.members.resume",
  "sharing.members.revoke",
  "sharing.members.delete",
  "sharing.invitations.list",
  "sharing.invitations.create",
  "sharing.invitations.revoke",
  "sharing.channels.available",
  "sharing.channels.wechat.start",
  "sharing.channels.wechat.get",
  "sharing.channels.wechat.cancel",
  "sharing.channels.wechat.verify",
  "sharing.channels.unbind",
  "sharing.usage.summary",
] as const;
export type ApplicationMethod = (typeof applicationMethods)[number];
export type ApplicationFailure = {
  status: number;
  code: string;
  message: string;
  /** Original operation identity; never an invitation to regenerate/retry it. */
  commandId?: string;
  details?: unknown;
};
export type ApplicationReply =
  { ok: true; value: unknown } | { ok: false; error: ApplicationFailure };
export type ApplicationInvocation = {
  id: string;
  method: ApplicationMethod;
  params?: unknown;
  identityGeneration?: string;
};
export type ApplicationConnection =
  { mode: "local" } | { mode: "remote"; url: string };
export type ApplicationCallOptions = {
  identityGeneration?: string;
  signal?: AbortSignal;
};
export interface ApplicationCaller {
  call(
    method: ApplicationMethod,
    params?: unknown,
    options?: ApplicationCallOptions,
  ): Promise<unknown>;
}
export class ApplicationUnavailable extends Error {
  readonly status = 503;
}
export class ApplicationRequestError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
    public commandId?: string,
    public details?: unknown,
  ) {
    super(message);
  }
}
