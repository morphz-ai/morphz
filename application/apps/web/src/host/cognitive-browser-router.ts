import {
  parseBrowserContext,
  parseBrowserRequest,
  parseBrowserResult,
  type BrowserContext,
  type BrowserRequest,
  type BrowserHostErrorCode,
  type BrowserResultMap,
  type BrowserTextQuote,
  type DeclarativeInspectorPanel,
  type DeclarativeToolbarAction,
} from "../../../../packages/cognitive-app-sdk/src/browser-wire.js";
import {
  parseCognitiveSurfaceContext,
  type CognitiveSurfaceContext,
} from "../../../../packages/core/src/cognitive-app-surface-context.js";
import { canonicalJsonBytes } from "../../../../packages/cognitive-app-sdk/src/domain-wire.js";
import type {
  CognitiveAppCapability,
  CognitiveAppManifestV1,
  JsonValue,
  OperationResourceReference,
} from "../../../../packages/cognitive-app-sdk/src/protocol.js";
import {
  parseCognitiveAppViewResponse,
  type CognitiveAppViewUi,
} from "../../../../packages/core/src/cognitive-app-view-api.js";
import type { ApplicationMethod } from "../../../../packages/core/src/application-api.js";
import type { CallOptions } from "../../../../packages/core/src/http-application-client.js";

/** Trusted presentation ports only. A guest supplies none of these. The two
 * object owners must resolve the real catalog locator, preserve opaque versions,
 * and acknowledge their original navigation/unsent-draft owner. They may not
 * manufacture a content ID from an author's object ID or submit an input. */
export interface CognitiveBrowserRouterPorts {
  call(
    method: ApplicationMethod,
    parameters: unknown,
    options: CallOptions,
  ): Promise<unknown>;
  openObject(
    request: {
      source: CognitiveAppViewUi;
      object: OperationResourceReference;
      locator?: Record<string, JsonValue>;
    },
    signal: AbortSignal,
  ): Promise<{ opened: true; object: OperationResourceReference }>;
  compose(
    request: {
      source: CognitiveAppViewUi;
      text: string;
      object?: OperationResourceReference;
      quotes?: readonly BrowserTextQuote[];
    },
    signal: AbortSignal,
  ): Promise<{ prepared: true }>;
  bindProject?(
    request: {
      source: CognitiveAppViewUi;
      appObjectId: string;
      title: string;
      kind?: string;
      summary?: string;
      currentProjectId?: string | null;
    },
    signal: AbortSignal,
  ): Promise<BrowserResultMap["bindProject"]>;
  setToolbarActions?(actions: readonly DeclarativeToolbarAction[]): void;
  setSurfaceContext?(context: CognitiveSurfaceContext | null): void;
  setInspectorPanel?(panel: DeclarativeInspectorPanel | null): void;
  copyText?(text: string, signal: AbortSignal): Promise<{ copied: boolean }>;
  readonly discussionsEnabled?: boolean;
  discussions?(
    request: {
      source: CognitiveAppViewUi;
    } & Omit<Extract<BrowserRequest, { method: "discussions" }>, "method">,
    signal: AbortSignal,
  ): Promise<BrowserResultMap["discussions"]>;
  readonly blobOrigin?: string;
  /** Optional v1 SDK host extensions for private storage, live stream & invalidation. */
  v1Extensions?: {
    privateStore?: {
      get(key: string): Promise<unknown>;
      set(key: string, value: unknown): Promise<void>;
      remove(key: string): Promise<boolean>;
      list(options?: { afterKey?: string; limit?: number }): Promise<{
        items: readonly { key: string; updatedAt: string }[];
        nextCursor: string | null;
      }>;
    };
    conversationStream?: {
      readProjection(options?: {
        projectId?: string;
        afterUpdatedAt?: string;
        limit?: number;
      }): Promise<unknown>;
    };
    invalidation?: {
      subscribe(listener: (event: { kind: string; scope?: string }) => void): () => void;
    };
  };
}
class RouterError extends Error {
  constructor(readonly code: BrowserHostErrorCode) {
    super("Cognitive browser request cannot use this view.");
  }
}
const equal = (a: unknown, b: unknown) =>
  new TextDecoder().decode(canonicalJsonBytes(a)) ===
  new TextDecoder().decode(canonicalJsonBytes(b));
const requireMatch = (condition: unknown, code: BrowserHostErrorCode) => {
  if (!condition) throw new RouterError(code);
};

/** Fixed eight-operation mapping. Public Human services still own authority,
 * mutations and receipts; this leaf never calls Agent tools or legacy UI RPC.
 * Wire validity is not an authorization. Every request crosses the current
 * same-view readUi gate before and after the work, including owner callbacks. */
const CAPABILITY_ACTION_TO_METHOD: Record<string, Record<string, ApplicationMethod>> = {
  "sharing:manage": {
    "members.list": "sharing.members.list",
    "members.create": "sharing.members.create",
    "members.update": "sharing.members.update",
    "members.pause": "sharing.members.pause",
    "members.resume": "sharing.members.resume",
    "members.revoke": "sharing.members.revoke",
    "members.delete": "sharing.members.delete",
    "invitations.list": "sharing.invitations.list",
    "invitations.create": "sharing.invitations.create",
    "invitations.revoke": "sharing.invitations.revoke",
    "usage.summary": "sharing.usage.summary",
  },
  "channels:bind": {
    "channels.available": "sharing.channels.available",
    "channels.unbind": "sharing.channels.unbind",
    "wechat.start": "sharing.channels.wechat.start",
    "wechat.get": "sharing.channels.wechat.get",
    "wechat.cancel": "sharing.channels.wechat.cancel",
    "wechat.verify": "sharing.channels.wechat.verify",
  },
};

export function createCognitiveBrowserRouter(
  initial: CognitiveAppViewUi,
  ports: CognitiveBrowserRouterPorts,
) {
  const fixed = parseCognitiveAppViewResponse("readUi", initial);
  const compose = fixed.manifest.permissions.includes("input.compose");
  const discussionsEnabled = Boolean(ports.discussionsEnabled);
  const declaredCapabilities: readonly CognitiveAppCapability[] =
    (fixed.definition as unknown as { format?: string }).format === "morphz-cognitive-app/v1.1"
      ? (fixed.definition as unknown as CognitiveAppManifestV1).capabilities
      : [];
  const hasCapability = (cap: CognitiveAppCapability) =>
    declaredCapabilities.includes(cap);
  const target = {
    projectId: fixed.binding.projectId,
    appId: fixed.binding.appId,
    version: fixed.binding.version,
    connectionId: fixed.binding.connectionId,
    expectedDefinitionHash: fixed.authority.definitionHash,
    expectedGrantRevision: fixed.grantRevision,
    expectedConnectionRevision: fixed.connectionRevision,
  };
  // Status/recovery retain the original command's scope. Neither creates a
  // replacement command or silently repeats invoke.
  const commandTarget = {
    projectId: target.projectId,
    appId: target.appId,
    version: target.version,
    connectionId: target.connectionId,
    expectedDefinitionHash: target.expectedDefinitionHash,
  };
  function scope(input: BrowserContext, requireActive = true): BrowserContext {
    const context = parseBrowserContext(input);
    requireMatch(
      equal(context.definition, fixed.definition) &&
        equal(context.authority, fixed.authority) &&
        context.view.id === fixed.view.id &&
        context.view.bindingRevision === fixed.binding.revision &&
        context.ui.compose === compose &&
        Boolean(context.ui.discussions) === discussionsEnabled,
      "forbidden",
    );
    if (requireActive) requireMatch(context.view.active, "forbidden");
    return context;
  }
  function active(signal: AbortSignal) {
    if (signal.aborted) throw new RouterError("unavailable");
  }
  async function authorize(input: BrowserContext, signal: AbortSignal) {
    // Hidden presentation still needs current metadata authorization to keep
    // this document warm. Operation admission separately requires active=true.
    const context = scope(input, false);
    active(signal);
    const current = parseCognitiveAppViewResponse(
      "readUi",
      await ports.call(
        "cognitive-app-views.read-ui",
        {
          viewId: fixed.view.id,
          expectedViewRevision: context.view.revision,
          expectedBindingRevision: fixed.binding.revision,
        },
        { signal },
      ),
    );
    active(signal);
    requireMatch(
      equal(current.definition, fixed.definition) &&
        equal(current.authority, fixed.authority) &&
        current.binding.projectId === fixed.binding.projectId &&
        current.binding.connectionId === fixed.binding.connectionId &&
        current.binding.revision === fixed.binding.revision &&
        current.view.id === fixed.view.id &&
        current.view.revision === context.view.revision &&
        equal(current.view.state, context.view.state) &&
        current.grantRevision === fixed.grantRevision &&
        current.connectionRevision === fixed.connectionRevision &&
        current.manifest.permissions.includes("input.compose") === compose,
      "conflict",
    );
    return current;
  }
  return {
    /** Host selects visibility/theme/return geometry; the guest cannot retarget
     * the authority. A persisted UI read supplies exact initial navigation. */
    context(
      presentation: Pick<BrowserContext, "theme" | "presentation"> & {
        active: boolean;
      },
    ): BrowserContext {
      return parseBrowserContext({
        definition: fixed.definition,
        authority: fixed.authority,
        view: {
          id: fixed.view.id,
          revision: fixed.view.revision,
          bindingRevision: fixed.binding.revision,
          active: presentation.active,
          state: fixed.view.state,
        },
        ui: {
          compose,
          ...(discussionsEnabled ? { discussions: true } : {}),
        },
        ...(declaredCapabilities.length
          ? { capabilities: declaredCapabilities }
          : {}),
        theme: presentation.theme,
        presentation: presentation.presentation,
      });
    },
    async authorize(context: BrowserContext, signal: AbortSignal) {
      await authorize(context, signal);
    },
    async request(
      raw: BrowserRequest,
      input: BrowserContext,
      signal: AbortSignal,
    ) {
      // Independent finite snapshots precede the first service await. No
      // mutable latest-view slot is shared between concurrent requests.
      const context = scope(input);
      const request = parseBrowserRequest(raw, context);
      if (request.method === "compose") requireMatch(compose, "forbidden");
      if (request.method === "saveState")
        requireMatch(
          request.expectedRevision === context.view.revision,
          "conflict",
        );
      const source = await authorize(context, signal);
      active(signal);
      let result: unknown;
      let end = context;
      switch (request.method) {
        case "ready":
          result = context;
          break;
        case "invoke":
          result = await ports.call(
            "cognitive-apps.invoke",
            structuredClone({
              ...target,
              operationId: request.operationId,
              parameters: request.parameters,
              resources: request.resources,
              commandId: request.commandId,
            }),
            { signal },
          );
          break;
        case "readObject":
          result = await ports.call(
            "cognitive-apps.read-object",
            structuredClone({
              ...target,
              object: request.object,
              maxBytes: request.maxBytes,
              ...(request.view !== undefined ? { view: request.view } : {}),
              ...(request.entry !== undefined ? { entry: request.entry } : {}),
              ...(request.offset !== undefined
                ? { offset: request.offset }
                : {}),
              ...(request.limit !== undefined ? { limit: request.limit } : {}),
            }),
            { signal },
          );
          break;
        case "commandStatus":
        case "recoverReceipt":
          result = await ports.call(
            request.method === "commandStatus"
              ? "cognitive-apps.command-status"
              : "cognitive-apps.recover",
            { ...commandTarget, commandId: request.commandId },
            { signal },
          );
          break;
        case "openObject": {
          result = await ports.openObject(
            structuredClone({
              source,
              object: request.object,
              ...(request.locator !== undefined
                ? { locator: request.locator }
                : {}),
            }),
            signal,
          );
          break;
        }
        case "compose": {
          result = await ports.compose(
            structuredClone({
              source,
              text: request.text,
              ...(request.object ? { object: request.object } : {}),
              ...(request.quotes?.length ? { quotes: request.quotes } : {}),
            }),
            signal,
          );
          break;
        }
        case "saveState": {
          const response = parseCognitiveAppViewResponse(
            "save",
            await ports.call(
              "cognitive-app-views.save",
              structuredClone({
                viewId: fixed.view.id,
                expectedViewRevision: request.expectedRevision,
                expectedBindingRevision: fixed.binding.revision,
                commandId: crypto.randomUUID(),
                state: request.state,
              }),
              { signal },
            ),
          );
          requireMatch(
            response.receipt.viewId === fixed.view.id &&
              response.receipt.bindingRevision === fixed.binding.revision &&
              response.receipt.viewRevision === request.expectedRevision + 1,
            "contract",
          );
          // This is the original receipt + original state, not a later read
          // impersonating that acknowledgement. Later changes fail the gate.
          result = {
            revision: response.receipt.viewRevision,
            state: request.state,
          };
          end = parseBrowserContext({
            ...context,
            view: {
              ...context.view,
              revision: response.receipt.viewRevision,
              state: request.state,
            },
          });
          break;
        }
        case "bindProject": {
          if (!ports.bindProject) throw new RouterError("unavailable");
          result = await ports.bindProject(
            structuredClone({
              source,
              appObjectId: request.appObjectId,
              title: request.title,
              ...(request.kind ? { kind: request.kind } : {}),
              ...(request.summary !== undefined
                ? { summary: request.summary }
                : {}),
              ...(request.currentProjectId !== undefined
                ? { currentProjectId: request.currentProjectId }
                : {}),
            }),
            signal,
          );
          break;
        }
        case "privateStore": {
          requireMatch(hasCapability("storage:private"), "forbidden");
          const scopeKey = `view:${fixed.binding.appId}`;
          if (request.action === "get") {
            const entry = (await ports.call(
              "app-private-store.get",
              { appId: fixed.binding.appId, scopeKey, storeKey: request.key },
              { signal },
            )) as { storeKey: string; valueJson: string; revision: number; updatedAt: string } | null;
            result = entry
              ? {
                  key: entry.storeKey,
                  value: JSON.parse(entry.valueJson),
                  revision: entry.revision,
                  updatedAt: entry.updatedAt,
                }
              : null;
          } else if (request.action === "set") {
            const saved = (await ports.call(
              "app-private-store.set",
              {
                appId: fixed.binding.appId,
                scopeKey,
                storeKey: request.key,
                valueJson: JSON.stringify(request.value),
                ...(request.expectedRevision !== undefined
                  ? { expectedRevision: request.expectedRevision }
                  : {}),
              },
              { signal },
            )) as { storeKey: string; valueJson: string; revision: number; updatedAt: string };
            result = {
              key: saved.storeKey,
              value: JSON.parse(saved.valueJson),
              revision: saved.revision,
              updatedAt: saved.updatedAt,
            };
          } else if (request.action === "delete") {
            const deleted = Boolean(
              await ports.call(
                "app-private-store.remove",
                { appId: fixed.binding.appId, scopeKey, storeKey: request.key },
                { signal },
              ),
            );
            result = { deleted };
          } else {
            const page = (await ports.call(
              "app-private-store.list",
              {
                appId: fixed.binding.appId,
                scopeKey,
                ...(request.afterKey !== undefined ? { afterKey: request.afterKey } : {}),
                ...(request.limit !== undefined ? { limit: request.limit } : {}),
              },
              { signal },
            )) as {
              entries: Array<{ storeKey: string; valueJson: string; revision: number; updatedAt: string }>;
              nextCursor: string | null;
            };
            result = {
              entries: page.entries.map((entry) => ({
                key: entry.storeKey,
                value: JSON.parse(entry.valueJson),
                revision: entry.revision,
                updatedAt: entry.updatedAt,
              })),
              nextCursor: page.nextCursor,
            };
          }
          break;
        }
        case "blobs": {
          requireMatch(hasCapability("storage:blobs"), "forbidden");
          const appId = fixed.binding.appId;
          const resolvedBlobOrigin =
            ports.blobOrigin && ports.blobOrigin !== "null"
              ? ports.blobOrigin.replace(/\/+$/, "")
              : "";
          if (request.action === "beginUpload") {
            requireMatch(
              request.fileName !== undefined &&
                request.mimeType !== undefined &&
                request.byteLength !== undefined,
              "invalid",
            );
            const ticket = (await ports.call(
              "cognitive-app-sdk.blobs.begin-upload",
              {
                appId,
                fileName: request.fileName,
                mimeType: request.mimeType,
                byteLength: request.byteLength,
                ...(request.expectedSha256 !== undefined
                  ? { expectedSha256: request.expectedSha256 }
                  : {}),
              },
              { signal },
            )) as { uploadPath: string; [key: string]: unknown };
            result = {
              ...ticket,
              uploadUrl: `${resolvedBlobOrigin}${ticket.uploadPath}`,
            };
          } else if (request.action === "openReadUrl") {
            requireMatch(request.blobId !== undefined, "invalid");
            const ticket = (await ports.call(
              "cognitive-app-sdk.blobs.open-read-url",
              { appId, blobId: request.blobId },
              { signal },
            )) as { readPath: string; [key: string]: unknown };
            result = {
              ...ticket,
              readUrl: `${resolvedBlobOrigin}${ticket.readPath}`,
            };
          } else if (request.action === "list") {
            result = await ports.call(
              "cognitive-app-sdk.blobs.list",
              {
                appId,
                ...(request.afterCreatedAt !== undefined
                  ? { afterCreatedAt: request.afterCreatedAt }
                  : {}),
                ...(request.afterBlobId !== undefined
                  ? { afterBlobId: request.afterBlobId }
                  : {}),
                ...(request.limit !== undefined ? { limit: request.limit } : {}),
              },
              { signal },
            );
          } else if (request.action === "stat") {
            requireMatch(request.blobId !== undefined, "invalid");
            result = await ports.call(
              "cognitive-app-sdk.blobs.stat",
              { appId, blobId: request.blobId },
              { signal },
            );
          } else {
            requireMatch(request.blobId !== undefined, "invalid");
            result = await ports.call(
              "cognitive-app-sdk.blobs.delete",
              { appId, blobId: request.blobId },
              { signal },
            );
          }
          break;
        }
        case "asyncJobs": {
          const appId = fixed.binding.appId;
          if (request.action === "list") {
            result = await ports.call(
              "cognitive-app-sdk.async-jobs.list",
              {
                appId,
                ...(request.afterUpdatedAt !== undefined
                  ? { afterUpdatedAt: request.afterUpdatedAt }
                  : {}),
                ...(request.afterJobId !== undefined
                  ? { afterJobId: request.afterJobId }
                  : {}),
                ...(request.limit !== undefined ? { limit: request.limit } : {}),
              },
              { signal },
            );
          } else if (request.action === "get") {
            requireMatch(request.jobId !== undefined, "invalid");
            const job = (await ports.call(
              "cognitive-app-sdk.async-jobs.get",
              { jobId: request.jobId },
              { signal },
            )) as { appId?: string } | null;
            if (job && job.appId !== appId) {
              throw new RouterError("forbidden");
            }
            result = job;
          } else {
            requireMatch(request.jobId !== undefined, "invalid");
            const existing = (await ports.call(
              "cognitive-app-sdk.async-jobs.get",
              { jobId: request.jobId },
              { signal },
            )) as { appId?: string } | null;
            requireMatch(existing !== null && existing.appId === appId, "forbidden");
            result = await ports.call(
              "cognitive-app-sdk.async-jobs.cancel",
              { jobId: request.jobId },
              { signal },
            );
          }
          break;
        }
        case "capabilityCall": {
          requireMatch(hasCapability(request.capability), "forbidden");
          const method = CAPABILITY_ACTION_TO_METHOD[request.capability]?.[request.action];
          requireMatch(Boolean(method), "not_found");
          result = await ports.call(
            method!,
            request.params !== undefined ? structuredClone(request.params) : {},
            { signal },
          );
          break;
        }
        case "setToolbarActions": {
          ports.setToolbarActions?.(structuredClone(request.actions));
          result = { updated: true };
          break;
        }
        case "setSurfaceContext": {
          const stamped = request.surfaceContext
            ? parseCognitiveSurfaceContext({
                appId: fixed.binding.appId,
                viewId: fixed.view.id,
                ...request.surfaceContext,
              })
            : null;
          ports.setSurfaceContext?.(stamped);
          result = { updated: true };
          break;
        }
        case "setInspectorPanel": {
          ports.setInspectorPanel?.(
            request.panel ? structuredClone(request.panel) : null,
          );
          result = { updated: true };
          break;
        }
        case "copyText": {
          result = ports.copyText
            ? await ports.copyText(request.text, signal)
            : { copied: false };
          break;
        }
        case "discussions": {
          if (!ports.discussions) {
            result =
              request.action === "list"
                ? { enabled: false, items: [], nextCursor: null }
                : { opened: false };
          } else {
            const { method: _method, ...rest } = request;
            result = await ports.discussions(
              structuredClone({ source, ...rest }),
              signal,
            );
          }
          break;
        }
      }
      active(signal);
      let checked: ReturnType<typeof parseBrowserResult>;
      try {
        checked = parseBrowserResult(request, result, context);
      } catch {
        throw new RouterError("contract");
      }
      await authorize(end, signal);
      active(signal);
      return checked;
    },
  };
}
