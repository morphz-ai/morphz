import { z } from "zod";
import {
  CognitiveAppProtocolError,
  isPortableText,
  parseCognitiveAppDefinition,
  parseCognitiveAppManifestV1,
  parseOperationResources,
  parseProtocolValue,
  parseWireJson,
  sanitizeComposedText,
  validateOperationValueForDefinition,
  type CognitiveAppCapability,
  type CognitiveAppDefinition,
  type CognitiveAppManifestV1,
  type JsonValue,
  type OperationResourceReference,
} from "./protocol.js";
import {
  canonicalJsonBytes,
  domainObjectContentBytes,
  objectReadViews,
  parseDomainAuthority,
  parseInvokeResponse,
  parseObjectReadResponse,
  type DomainAuthorityReference,
  type DomainObjectReadResponse,
  type DomainObjectSummary,
  type DomainReadResult,
} from "./domain-wire.js";

/** Pure UI wire only. Valid data is not an authorization or completion proof. */
export const cognitiveBrowserProtocol = "morphz-cognitive-ui/v1" as const;
export const cognitiveBrowserLimits = Object.freeze({
  pending: 16,
  deadlineMs: 30_000,
} as const);
export const cognitiveBrowserCommandStates = Object.freeze([
  "admitted",
  "dispatching",
  "unknown",
  "committed",
  "rejected",
  "cancelled",
] as const);
export type BrowserCommandState =
  (typeof cognitiveBrowserCommandStates)[number];
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const opaque = z.string().min(1).max(200).refine(isPortableText);
const revision = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER - 1);
const timestamp = z.string().max(64).pipe(z.iso.datetime());
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const resource = z.object({ objectId: opaque, versionRef: opaque }).strict();
const navigation = z
  .object({
    object: resource.optional(),
    view: z.string().max(100).refine(isPortableText).optional(),
  })
  .strict();
export type BrowserNavigationState = {
  readonly object?: OperationResourceReference;
  readonly view?: string;
};
export type ExtendedBrowserNavigationState = BrowserNavigationState & {
  readonly [key: string]: JsonValue | OperationResourceReference | undefined;
};
export const privateStoreValueBytes = 262_144;
export const opaqueLocatorBytes = 2048;
export const cognitiveSurfaceContextBytes = 2048;
export const declarativeInspectorPanelBytes = 131_072;
export const inspectorPanelIcons = Object.freeze([
  "activity",
  "annotations",
  "outline",
  "book",
  "users",
  "sparkles",
  "layers",
  "sliders",
  "bookmark",
  "file-text",
  "info",
] as const);
export type InspectorPanelIcon = (typeof inspectorPanelIcons)[number];
export const intrinsicInspectorPanelIds = Object.freeze([
  "activity",
  "permissions",
  "schedules",
  "settings",
] as const);
const intrinsicInspectorPanelIdSet = new Set<string>(
  intrinsicInspectorPanelIds,
);
const forbiddenLocatorTopKeys = new Set([
  "body",
  "text",
  "content",
  "quote",
  "raw",
  "draft",
  "secret",
]);

/** Validates an opaque bounded locator JSON object without business payload fields. */
export function parseBoundedOpaqueLocator(
  input: unknown,
): Record<string, JsonValue> {
  const value = parseWireJson(detached(input));
  check(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "Locator must be a plain JSON object.",
  );
  for (const key of Object.keys(value)) {
    check(
      !forbiddenLocatorTopKeys.has(key),
      `Locator forbids business payload key '${key}'.`,
    );
  }
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  check(
    bytes <= opaqueLocatorBytes,
    `Locator exceeds ${opaqueLocatorBytes}-byte budget.`,
  );
  return value as Record<string, JsonValue>;
}

const contextShape = z
  .object({
    definition: z.unknown(),
    authority: z.unknown(),
    view: z
      .object({
        id,
        revision,
        bindingRevision: revision,
        active: z.boolean(),
        state: z.unknown(),
      })
      .strict(),
    ui: z
      .object({ compose: z.boolean(), discussions: z.boolean().optional() })
      .strict(),
    capabilities: z.array(opaque).max(32).optional(),
    theme: z
      .object({
        appearance: z.enum(["system", "light", "dark"]),
        accent: z.enum(["cyan", "iris", "coral", "mono"]),
        resolvedScheme: z.enum(["light", "dark"]).optional(),
        ambientBackdrop: z.enum(["solid", "scenery", "butterfly"]).optional(),
        reducedTransparency: z.boolean().optional(),
        nativeContrast: z.boolean().optional(),
        motion: z.enum(["full", "reduced"]).optional(),
      })
      .strict(),
    presentation: z
      .object({
        mode: z.enum(["workspace", "immersive"]),
        returnControl: z
          .object({
            left: z.number().finite().min(0),
            top: z.number().finite().min(0),
            width: z.number().finite().min(0),
            height: z.number().finite().min(0),
          })
          .strict()
          .nullable(),
      })
      .strict(),
  })
  .strict();
export type BrowserContext = {
  readonly definition: CognitiveAppDefinition | CognitiveAppManifestV1;
  readonly authority: DomainAuthorityReference;
  readonly view: Readonly<
    Omit<z.infer<typeof contextShape>["view"], "state">
  > & { readonly state: BrowserNavigationState | ExtendedBrowserNavigationState };
  readonly ui: Readonly<z.infer<typeof contextShape>["ui"]>;
  readonly capabilities?: readonly CognitiveAppCapability[];
  readonly theme: Readonly<z.infer<typeof contextShape>["theme"]>;
  readonly presentation: {
    readonly mode: "workspace" | "immersive";
    readonly returnControl: Readonly<
      NonNullable<z.infer<typeof contextShape>["presentation"]["returnControl"]>
    > | null;
  };
};
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CognitiveAppProtocolError(message);
}
function detached(input: unknown): unknown {
  return JSON.parse(JSON.stringify(parseWireJson(input)));
}
export function parseBrowserNavigationState(
  input: unknown,
): BrowserNavigationState {
  return navigation.parse(detached(input));
}

export const extendedNavigationStateBytes = 4096;
const forbiddenNavigationTopKeys = new Set([
  "body",
  "draft",
  "content",
  "raw",
  "secret",
]);

/** Relaxed SDK v1.1 NavigationState: accepts arbitrary bounded plain JSON <= 4 KiB
 * while forbidding document body/draft payloads at top level. */
export function parseExtendedNavigationState(
  input: unknown,
): Record<string, JsonValue> {
  const value = parseWireJson(detached(input));
  check(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "Extended navigation state must be a plain JSON object.",
  );
  for (const key of Object.keys(value)) {
    check(
      !forbiddenNavigationTopKeys.has(key),
      `Extended navigation state forbids business payload key '${key}'.`,
    );
  }
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  check(
    bytes <= extendedNavigationStateBytes,
    `Extended navigation state exceeds ${extendedNavigationStateBytes}-byte budget.`,
  );
  return value as Record<string, JsonValue>;
}

/** Format-aware navigation validator: v1 stays strict `{ object?, view? }`,
 * while v1.1 allows bounded <= 4 KiB JSON with validated `object` if present. */
export function parseViewNavigationState(
  input: unknown,
  extended: boolean,
): BrowserNavigationState | ExtendedBrowserNavigationState {
  if (!extended) return parseBrowserNavigationState(input);
  const state = parseExtendedNavigationState(input);
  if (state.object !== undefined) {
    resource.parse(state.object);
  }
  return state as ExtendedBrowserNavigationState;
}

type MutableJsonValue =
  | string
  | number
  | boolean
  | null
  | MutableJsonValue[]
  | { [key: string]: MutableJsonValue };

/** Copies defined entries from a validated navigation state into a plain mutable JSON record. */
export function navigationStateToRecord(
  state: BrowserNavigationState | ExtendedBrowserNavigationState,
): Record<string, MutableJsonValue> {
  const record: Record<string, MutableJsonValue> = {};
  for (const [key, value] of Object.entries(state)) {
    if (value !== undefined) {
      record[key] = JSON.parse(JSON.stringify(value)) as MutableJsonValue;
    }
  }
  return record;
}

const textQuoteShape = z
  .object({
    id: id,
    text: z.string().min(1).max(4000).refine(isPortableText),
    comment: z.string().max(2000).refine(isPortableText).optional(),
    path: z.string().max(512).refine(isPortableText).optional(),
    line: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    side: z.enum(["old", "new"]).optional(),
    object: resource.optional(),
    label: z.string().max(180).refine(isPortableText).optional(),
    locator: z.unknown().optional(),
  })
  .strict();
export type BrowserTextQuote = Omit<
  z.infer<typeof textQuoteShape>,
  "locator"
> & {
  readonly locator?: Record<string, JsonValue>;
};

const surfaceContextInputShape = z
  .object({
    label: z
      .string()
      .trim()
      .min(1)
      .max(180)
      .refine(isPortableText),
    summary: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .refine(isPortableText)
      .optional(),
    object: resource.optional(),
    locator: z.unknown().optional(),
  })
  .strict();
export type BrowserSurfaceContextInput = {
  readonly label: string;
  readonly summary?: string;
  readonly object?: OperationResourceReference;
  readonly locator?: Record<string, JsonValue>;
} | null;

export function parseBrowserSurfaceContextInput(
  input: unknown,
): BrowserSurfaceContextInput {
  if (input === null) return null;
  const raw = surfaceContextInputShape.parse(detached(input));
  const locator =
    raw.locator !== undefined
      ? parseBoundedOpaqueLocator(raw.locator)
      : undefined;
  const result = {
    label: raw.label,
    ...(raw.summary !== undefined ? { summary: raw.summary } : {}),
    ...(raw.object !== undefined ? { object: raw.object } : {}),
    ...(locator !== undefined ? { locator } : {}),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(result)).byteLength;
  check(
    bytes <= cognitiveSurfaceContextBytes,
    `Surface context exceeds ${cognitiveSurfaceContextBytes}-byte budget.`,
  );
  return result;
}

const toolbarActionShape = z
  .object({
    id: id,
    label: z.string().min(1).max(60).refine(isPortableText),
    kind: z.enum(["button", "segmented", "search", "status"]),
    icon: z
      .enum([
        "activity",
        "annotations",
        "outline",
        "book",
        "layers",
        "code",
        "play",
        "refresh",
        "plus",
        "terminal",
        "globe",
        "search",
        "bookmark",
        "sliders",
      ])
      .optional(),
    variant: z.enum(["primary", "secondary", "ghost"]).optional(),
    display: z.enum(["icon", "label", "icon-label"]).optional(),
    active: z.boolean().optional(),
    disabled: z.boolean().optional(),
  })
  .strict();
export type DeclarativeToolbarAction = z.infer<typeof toolbarActionShape>;

const inspectorSecondaryActionShape = z
  .object({
    actionId: opaque,
    label: z.string().trim().min(1).max(40).refine(isPortableText),
  })
  .strict();
const inspectorItemShape = z
  .object({
    id,
    title: z.string().trim().min(1).max(180).refine(isPortableText),
    subtitle: z.string().trim().min(1).max(240).refine(isPortableText).optional(),
    excerpt: z.string().trim().min(1).max(600).refine(isPortableText).optional(),
    badge: z.string().trim().min(1).max(40).refine(isPortableText).optional(),
    active: z.boolean().optional(),
    actionId: opaque.optional(),
    secondaryAction: inspectorSecondaryActionShape.optional(),
  })
  .strict();
export type DeclarativeInspectorItem = z.infer<typeof inspectorItemShape>;
const inspectorSectionShape = z
  .object({
    id,
    title: z.string().trim().min(1).max(80).refine(isPortableText).optional(),
    emptyText: z.string().trim().min(1).max(240).refine(isPortableText).optional(),
    items: z.array(inspectorItemShape).max(100),
  })
  .strict();
export type DeclarativeInspectorSection = z.infer<typeof inspectorSectionShape>;
const inspectorPanelShape = z
  .object({
    id: id.refine(
      (value) => !intrinsicInspectorPanelIdSet.has(value),
      "Inspector panel ID cannot collide with a built-in panel.",
    ),
    label: z.string().trim().min(1).max(60).refine(isPortableText),
    tooltip: z.string().trim().min(1).max(180).refine(isPortableText).optional(),
    icon: z.enum(inspectorPanelIcons),
    badgeCount: z.number().int().min(0).max(9999).optional(),
    headerActions: z.array(toolbarActionShape).max(4).optional(),
    sections: z.array(inspectorSectionShape).max(12),
  })
  .strict();
export type DeclarativeInspectorPanel = z.infer<typeof inspectorPanelShape>;

export function parseDeclarativeInspectorPanel(
  input: unknown,
): DeclarativeInspectorPanel | null {
  if (input === null) return null;
  const parsed = inspectorPanelShape.parse(detached(input));
  const bytes = new TextEncoder().encode(JSON.stringify(parsed)).byteLength;
  check(
    bytes <= declarativeInspectorPanelBytes,
    `Inspector panel exceeds ${declarativeInspectorPanelBytes}-byte budget.`,
  );
  return parsed;
}

const conversationProjectionItemShape = z
  .object({
    id: opaque,
    role: z.enum(["user", "assistant", "system", "tool"]),
    timestamp,
    text: z.string().max(16_000).refine(isPortableText),
    projectId: id.nullable().optional(),
    conversationId: id.nullable().optional(),
    redacted: z.boolean().optional(),
  })
  .strict();
export type ConversationProjectionItem = z.infer<
  typeof conversationProjectionItemShape
>;

const appInvalidationMessageShape = z
  .object({
    type: z.literal("invalidated"),
    reason: opaque,
    domains: z
      .array(
        z.enum([
          "projects",
          "tasks",
          "content",
          "conversations",
          "executions",
          "workspace",
          "private-store",
          "sharing",
          "channels",
        ]),
      )
      .max(16),
    objectIds: z.array(opaque).max(64).optional(),
    expectedRevision: revision.optional(),
    accessChanged: z.boolean().default(false),
  })
  .strict();
export type AppInvalidationMessage = z.infer<
  typeof appInvalidationMessageShape
>;

const privateStoreEntryShape = z
  .object({
    key: z.string().min(1).max(200).refine(isPortableText),
    value: z.unknown(),
    revision,
    updatedAt: timestamp,
  })
  .strict();

export const discussionAnchorShape = z
  .object({
    start: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    end: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    prefix: z.string().max(80).refine(isPortableText),
    suffix: z.string().max(80).refine(isPortableText),
    field: z.string().max(500).refine(isPortableText).optional(),
  })
  .strict()
  .refine((a) => a.end >= a.start);
export type BrowserDiscussionAnchor = z.infer<typeof discussionAnchorShape>;

export const discussionRectShape = z
  .object({
    left: z.number().finite(),
    top: z.number().finite(),
    width: z.number().finite().min(0),
    height: z.number().finite().min(0),
  })
  .strict();
export type BrowserDiscussionRect = z.infer<typeof discussionRectShape>;

export const discussionCursorShape = z
  .object({
    createdAtMicros: z.number().int().safe(),
    id: z.string().min(1).max(128).refine(isPortableText),
  })
  .strict();
export type BrowserDiscussionCursor = z.infer<typeof discussionCursorShape>;

export const browserDiscussionSummaryShape = z
  .object({
    id: z.string().min(1).max(128).refine(isPortableText),
    title: z.string().max(500).refine(isPortableText),
    preview: z.string().max(500).refine(isPortableText),
    createdAtMicros: z.number().int().safe(),
    publishToConversation: z.boolean(),
    unread: z.boolean(),
    label: z.string().max(500).refine(isPortableText).optional(),
    locator: z.unknown().optional(),
    anchor: discussionAnchorShape.optional(),
  })
  .strict();
export type BrowserDiscussionSummary = Readonly<
  Omit<z.infer<typeof browserDiscussionSummaryShape>, "locator">
> & { readonly locator?: Record<string, JsonValue> };
export type BrowserDiscussionsListResult = {
  readonly enabled: boolean;
  readonly items: readonly BrowserDiscussionSummary[];
  readonly nextCursor: BrowserDiscussionCursor | null;
};
export type BrowserDiscussionsOpenResult = {
  readonly opened: boolean;
};
export type PrivateStoreEntry = {
  readonly key: string;
  readonly value: JsonValue;
  readonly revision: number;
  readonly updatedAt: string;
};

export type DesktopFilePickResult = {
  readonly cancelled: boolean;
  readonly files: readonly {
    readonly name: string;
    readonly size: number;
    readonly mediaType?: string;
    readonly token: string;
  }[];
};

export type DesktopExportRequest = {
  readonly suggestedName: string;
  readonly mediaType: string;
  readonly content: string;
};

export function parseBrowserTextQuotes(
  input: unknown,
): readonly BrowserTextQuote[] {
  const quotes = z.array(textQuoteShape).max(32).parse(detached(input));
  return quotes.map((quote) => {
    const { locator, ...rest } = quote;
    return locator !== undefined
      ? { ...rest, locator: parseBoundedOpaqueLocator(locator) }
      : rest;
  });
}
export function parseDeclarativeToolbarActions(
  input: unknown,
): readonly DeclarativeToolbarAction[] {
  return z.array(toolbarActionShape).max(8).parse(detached(input));
}
export function parseConversationProjectionItem(
  input: unknown,
): ConversationProjectionItem {
  return conversationProjectionItemShape.parse(detached(input));
}
export function parseAppInvalidationMessage(
  input: unknown,
): AppInvalidationMessage {
  return appInvalidationMessageShape.parse(detached(input));
}
export function parsePrivateStoreEntry(input: unknown): PrivateStoreEntry {
  const raw = privateStoreEntryShape.parse(detached(input));
  const value = parseWireJson(raw.value);
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  check(
    bytes <= privateStoreValueBytes,
    "Private store value exceeds 256 KiB budget.",
  );
  return { ...raw, value };
}
function same(actual: unknown, expected: unknown) {
  check(
    new TextDecoder().decode(canonicalJsonBytes(actual)) ===
      new TextDecoder().decode(canonicalJsonBytes(expected)),
    "Browser response does not match its original scope.",
  );
}
export function parseBrowserContext(input: unknown): BrowserContext {
  const context = contextShape.parse(detached(input));
  const rawDef = context.definition as { format?: unknown };
  const definition =
    rawDef?.format === "morphz-cognitive-app/v1.1"
      ? parseCognitiveAppManifestV1(context.definition)
      : parseCognitiveAppDefinition(context.definition);
  const authority = parseDomainAuthority(context.authority);
  check(
    definition.ui !== null,
    "A cognitive browser view requires its exact optional UI definition.",
  );
  check(
    definition.id === authority.appId &&
      definition.version === authority.version,
    "Browser context definition differs from its fixed authority.",
  );
  const { capabilities, ...rest } = context;
  const extended = definition.format === "morphz-cognitive-app/v1.1";
  const viewState = parseViewNavigationState(context.view.state, extended);
  return {
    ...rest,
    view: { ...rest.view, state: viewState },
    definition,
    authority,
    ...(capabilities
      ? { capabilities: capabilities as readonly CognitiveAppCapability[] }
      : {}),
  };
}

export const browserCapabilityCallTargets = Object.freeze([
  "sharing:manage",
  "channels:bind",
] as const);
export type BrowserCapabilityCallTarget =
  (typeof browserCapabilityCallTargets)[number];

const privateStoreRequestShape = z.discriminatedUnion("action", [
  z
    .object({
      method: z.literal("privateStore"),
      action: z.literal("get"),
      key: z.string().min(1).max(200).refine(isPortableText),
    })
    .strict(),
  z
    .object({
      method: z.literal("privateStore"),
      action: z.literal("set"),
      key: z.string().min(1).max(200).refine(isPortableText),
      value: z.unknown(),
      expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("privateStore"),
      action: z.literal("delete"),
      key: z.string().min(1).max(200).refine(isPortableText),
    })
    .strict(),
  z
    .object({
      method: z.literal("privateStore"),
      action: z.literal("list"),
      afterKey: z.string().min(1).max(200).refine(isPortableText).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
]);

const requestShape = z.discriminatedUnion("method", [
  z.object({ method: z.literal("ready") }).strict(),
  z
    .object({
      method: z.literal("invoke"),
      operationId: opaque,
      parameters: z.unknown(),
      resources: z.array(resource).max(32),
      commandId: id.nullable(),
    })
    .strict(),
  z
    .object({
      method: z.literal("readObject"),
      object: resource,
      maxBytes: z
        .number()
        .int()
        .min(1)
        .max(256 * 1024),
      view: z.enum(objectReadViews).optional(),
      entry: z.string().max(4096).refine(isPortableText).optional(),
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      limit: z
        .number()
        .int()
        .min(1)
        .max(256 * 1024)
        .optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("openObject"),
      object: resource,
      locator: z.unknown().optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("compose"),
      text: z.string().max(30_000).transform(sanitizeComposedText),
      object: resource.optional(),
      quotes: z.array(textQuoteShape).max(32).optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("saveState"),
      expectedRevision: revision,
      state: z.unknown(),
    })
    .strict(),
  z
    .object({
      method: z.literal("bindProject"),
      appObjectId: opaque,
      title: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .refine(isPortableText),
      kind: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .refine(isPortableText)
        .optional(),
      summary: z.string().max(500).refine(isPortableText).optional(),
      currentProjectId: id.nullable().optional(),
    })
    .strict(),
  z.object({ method: z.literal("commandStatus"), commandId: id }).strict(),
  z.object({ method: z.literal("recoverReceipt"), commandId: id }).strict(),
  z
    .object({
      method: z.literal("privateStore"),
      action: z.enum(["get", "set", "delete", "list"]),
      key: z.string().min(1).max(200).refine(isPortableText).optional(),
      value: z.unknown().optional(),
      expectedRevision: z
        .number()
        .int()
        .min(0)
        .max(Number.MAX_SAFE_INTEGER)
        .optional(),
      afterKey: z.string().min(1).max(200).refine(isPortableText).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("blobs"),
      action: z.enum(["beginUpload", "openReadUrl", "list", "stat", "delete"]),
      blobId: id.optional(),
      fileName: z.string().min(1).max(255).refine(isPortableText).optional(),
      mimeType: z.string().min(1).max(120).refine(isPortableText).optional(),
      byteLength: z.number().int().min(1).max(536_870_912).optional(),
      expectedSha256: hash.optional(),
      afterCreatedAt: z.string().min(1).max(100).optional(),
      afterBlobId: id.optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("asyncJobs"),
      action: z.enum(["list", "get", "cancel"]),
      jobId: id.optional(),
      afterUpdatedAt: z.string().min(1).max(100).optional(),
      afterJobId: id.optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("capabilityCall"),
      capability: z.enum(browserCapabilityCallTargets),
      action: opaque,
      params: z.unknown().optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("setToolbarActions"),
      actions: z.array(toolbarActionShape).max(8),
    })
    .strict(),
  z
    .object({
      method: z.literal("setSurfaceContext"),
      surfaceContext: z.unknown().nullable(),
    })
    .strict(),
  z
    .object({
      method: z.literal("setInspectorPanel"),
      panel: z.unknown().nullable(),
    })
    .strict(),
  z
    .object({
      method: z.literal("copyText"),
      text: z.string().min(1).max(4096).refine(isPortableText),
    })
    .strict(),
  z
    .object({
      method: z.literal("discussions"),
      action: z.enum(["list", "open"]),
      objectId: opaque,
      versionRef: opaque.optional(),
      discussionId: z.string().min(1).max(128).refine(isPortableText).optional(),
      title: z
        .string()
        .trim()
        .min(1)
        .max(180)
        .refine(isPortableText)
        .optional(),
      label: z
        .string()
        .trim()
        .min(1)
        .max(180)
        .refine(isPortableText)
        .optional(),
      text: z
        .string()
        .trim()
        .min(1)
        .max(4000)
        .refine(isPortableText)
        .optional(),
      locator: z.unknown().optional(),
      anchor: discussionAnchorShape.optional(),
      rect: discussionRectShape.optional(),
      before: discussionCursorShape.optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
]);
type RequestShape = z.infer<typeof requestShape>;
export type BrowserRequest =
  | Exclude<
      RequestShape,
      | {
          method:
            | "invoke"
            | "capabilityCall"
            | "privateStore"
            | "openObject"
            | "compose"
            | "saveState"
            | "setSurfaceContext"
            | "setInspectorPanel"
            | "discussions";
        }
    >
  | {
      readonly method: "discussions";
      readonly action: "list" | "open";
      readonly objectId: string;
      readonly versionRef?: string;
      readonly discussionId?: string;
      readonly title?: string;
      readonly label?: string;
      readonly text?: string;
      readonly locator?: Record<string, JsonValue>;
      readonly anchor?: BrowserDiscussionAnchor;
      readonly rect?: BrowserDiscussionRect;
      readonly before?: BrowserDiscussionCursor;
      readonly limit?: number;
    }
  | {
      readonly method: "setSurfaceContext";
      readonly surfaceContext: BrowserSurfaceContextInput;
    }
  | {
      readonly method: "setInspectorPanel";
      readonly panel: DeclarativeInspectorPanel | null;
    }
  | {
      readonly method: "openObject";
      readonly object: OperationResourceReference;
      readonly locator?: Record<string, JsonValue>;
    }
  | {
      readonly method: "compose";
      readonly text: string;
      readonly object?: OperationResourceReference;
      readonly quotes?: readonly BrowserTextQuote[];
    }
  | {
      readonly method: "saveState";
      readonly expectedRevision: number;
      readonly state: BrowserNavigationState | ExtendedBrowserNavigationState;
    }
  | {
      readonly method: "invoke";
      readonly operationId: string;
      readonly parameters: JsonValue;
      readonly resources: readonly OperationResourceReference[];
      readonly commandId: string | null;
    }
  | {
      readonly method: "privateStore";
      readonly action: "get" | "set" | "delete" | "list";
      readonly key?: string;
      readonly value?: JsonValue;
      readonly expectedRevision?: number;
      readonly afterKey?: string;
      readonly limit?: number;
    }
  | {
      readonly method: "capabilityCall";
      readonly capability: BrowserCapabilityCallTarget;
      readonly action: string;
      readonly params?: JsonValue;
    };
export type BrowserMethod = BrowserRequest["method"];
export type BrowserRequestFor<M extends BrowserMethod> = Extract<
  BrowserRequest,
  { method: M }
>;
function requestWire(input: unknown): BrowserRequest {
  const request = requestShape.parse(detached(input));
  if (request.method === "invoke") {
    return {
      ...request,
      parameters: parseProtocolValue(request.parameters),
      resources: parseOperationResources("project", request.resources),
    };
  }
  if (request.method === "openObject") {
    const { locator, ...rest } = request;
    return locator !== undefined
      ? { ...rest, locator: parseBoundedOpaqueLocator(locator) }
      : rest;
  }
  if (request.method === "compose") {
    const { quotes, ...rest } = request;
    return quotes !== undefined
      ? { ...rest, quotes: parseBrowserTextQuotes(quotes) }
      : rest;
  }
  if (request.method === "saveState") {
    return {
      ...request,
      state: parseViewNavigationState(request.state, true),
    };
  }
  if (request.method === "setSurfaceContext") {
    return {
      method: "setSurfaceContext",
      surfaceContext: parseBrowserSurfaceContextInput(request.surfaceContext),
    };
  }
  if (request.method === "setInspectorPanel") {
    return {
      method: "setInspectorPanel",
      panel: parseDeclarativeInspectorPanel(request.panel),
    };
  }
  if (request.method === "privateStore") {
    const checked = privateStoreRequestShape.parse(detached(input));
    if (checked.action === "set") {
      const value = parseWireJson(checked.value);
      const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
      check(
        bytes <= privateStoreValueBytes,
        "Private store value exceeds 256 KiB budget.",
      );
      return { ...checked, value };
    }
    return checked;
  }
  if (request.method === "capabilityCall") {
    return {
      method: "capabilityCall",
      capability: request.capability,
      action: request.action,
      ...(request.params !== undefined
        ? { params: parseWireJson(request.params) }
        : {}),
    };
  }
  if (request.method === "discussions") {
    const { locator, ...rest } = request;
    return locator !== undefined
      ? { ...rest, locator: parseBoundedOpaqueLocator(locator) }
      : rest;
  }
  return request;
}
export function parseBrowserRequest(
  input: unknown,
  context: BrowserContext,
): BrowserRequest {
  const request = requestWire(input);
  if (request.method === "saveState") {
    return {
      ...request,
      state: parseViewNavigationState(
        request.state,
        context.definition.format === "morphz-cognitive-app/v1.1",
      ),
    };
  }
  if (request.method !== "invoke") return request;
  const operation = context.definition.operations.find(
    (item) => item.id === request.operationId,
  );
  check(operation, "Operation is absent from the exact browser definition.");
  check(
    (operation.effect === "read") === (request.commandId === null),
    "Read requires commandId:null; write/execute require an explicit original commandId.",
  );
  return {
    ...request,
    parameters: validateOperationValueForDefinition(
      context.definition,
      operation.inputSchema,
      request.parameters,
    ),
    resources: parseOperationResources(operation.scope, request.resources),
  };
}

const summary = resource
  .extend({
    kind: z
      .string()
      .min(1)
      .max(100)
      .refine(isPortableText)
      .refine((value) => value.trim().length > 0),
    title: z
      .string()
      .min(1)
      .max(180)
      .refine(isPortableText)
      .refine((value) => value.trim().length > 0),
  })
  .strict();
const summaries = z.array(summary).max(32);
const factsShape = z
  .object({
    commandId: id,
    operationId: opaque,
    effect: z.enum(["write", "execute"]),
    state: z.enum(cognitiveBrowserCommandStates),
    revision,
    projectionState: z.enum(["none", "pending", "projected"]),
    receiptRef: opaque.nullable(),
    receiptHash: hash.nullable(),
    committedAt: timestamp.nullable(),
    objects: summaries.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict();
/** Bounded projection of the existing ledger; no owner/source/connection secrets. */
export type BrowserCommandFacts = Readonly<
  Omit<z.infer<typeof factsShape>, "objects">
> & { readonly objects: readonly DomainObjectSummary[] | null };
const commandResultShape = z
  .object({
    kind: z.literal("command"),
    commandId: id,
    command: factsShape,
    result: z.unknown().optional(),
    contractIssue: z.literal("invalid-output").optional(),
    hostIssue: z
      .enum(["receipt-storage", "projection-pending", "unconfirmed"])
      .optional(),
    contentIds: z.array(id).max(32).optional(),
    observedCommitted: z
      .object({
        receiptId: opaque,
        receiptHash: hash,
        committedAt: timestamp,
        objects: summaries,
      })
      .strict()
      .optional(),
    persistence: z.literal("pending").optional(),
  })
  .strict();
export type BrowserCommandResult = Readonly<
  Omit<z.infer<typeof commandResultShape>, "result" | "command">
> & { readonly command: BrowserCommandFacts; readonly result?: JsonValue };
export type BrowserResultMap = {
  ready: BrowserContext;
  invoke: DomainReadResult | BrowserCommandResult;
  readObject: DomainObjectReadResponse;
  /** A received acknowledgement of actual original publication. Navigation may
   * destroy the source Document, so delivery/continuation is not guaranteed. */
  openObject: {
    readonly opened: true;
    readonly object: OperationResourceReference;
  };
  compose: { readonly prepared: true };
  saveState: {
    readonly revision: number;
    readonly state: BrowserNavigationState | ExtendedBrowserNavigationState;
  };
  bindProject:
    | {
        readonly status: "bound";
        readonly projectId: string;
        readonly projectTitle: string;
        readonly linkId: string;
      }
    | { readonly status: "unbound" }
    | { readonly status: "cancelled" };
  commandStatus: BrowserCommandFacts;
  recoverReceipt: BrowserCommandResult;
  privateStore:
    | PrivateStoreEntry
    | null
    | { readonly deleted: boolean }
    | {
        readonly entries: readonly PrivateStoreEntry[];
        readonly nextCursor: string | null;
      };
  blobs: JsonValue;
  asyncJobs: JsonValue;
  capabilityCall: JsonValue;
  setToolbarActions: { readonly updated: true };
  setSurfaceContext: { readonly updated: true };
  setInspectorPanel: { readonly updated: true };
  copyText: { readonly copied: boolean };
  discussions: BrowserDiscussionsListResult | BrowserDiscussionsOpenResult;
};
function validateSummaries(objects: readonly DomainObjectSummary[]) {
  check(
    new Set(objects.map((object) => object.objectId)).size === objects.length,
    "Receipt summaries contain duplicate object IDs.",
  );
  check(
    new TextEncoder().encode(JSON.stringify(objects)).byteLength <= 64 * 1024,
    "Receipt summaries exceed their fixed budget.",
  );
}
export function parseBrowserCommandFacts(input: unknown): BrowserCommandFacts {
  const command = factsShape.parse(detached(input));
  const hasReceipt =
    command.receiptRef !== null && command.receiptHash !== null;
  if (command.state === "committed") {
    check(
      hasReceipt &&
        command.committedAt !== null &&
        command.objects !== null &&
        command.projectionState !== "none",
      "Committed ledger facts require their verified receipt and projection state.",
    );
    validateSummaries(command.objects);
  } else if (command.state === "rejected") {
    check(
      hasReceipt &&
        command.committedAt === null &&
        command.objects === null &&
        command.projectionState === "none",
      "Rejected facts must not imply an object commit.",
    );
  } else {
    check(
      command.receiptRef === null &&
        command.receiptHash === null &&
        command.committedAt === null &&
        command.objects === null &&
        command.projectionState === "none",
      "Unresolved/cancelled facts must not manufacture a receipt or commit.",
    );
  }
  return command;
}
function commandResult(
  input: unknown,
  commandId: string,
  context: BrowserContext,
): BrowserCommandResult {
  const response = commandResultShape.parse(detached(input));
  const command = parseBrowserCommandFacts(response.command);
  check(
    response.commandId === commandId && command.commandId === commandId,
    "Command result differs from the original command.",
  );
  const operation = context.definition.operations.find(
    (item) => item.id === command.operationId,
  );
  check(
    operation && operation.effect === command.effect,
    "Command is outside the exact view operation definition.",
  );
  if (response.observedCommitted) {
    validateSummaries(response.observedCommitted.objects);
    check(
      response.persistence === "pending" &&
        response.hostIssue === "receipt-storage",
      "Observed author commit must retain its unconfirmed Host persistence.",
    );
    check(
      command.state === "admitted" ||
        command.state === "dispatching" ||
        command.state === "unknown",
      "Unconfirmed author commit cannot replace an existing terminal ledger fact.",
    );
  } else
    check(
      response.persistence === undefined,
      "Pending persistence requires its separately observed committed fact.",
    );
  if (response.hostIssue === "projection-pending")
    check(
      command.state === "committed" && command.projectionState === "pending",
      "Pending projection cannot manufacture a committed command.",
    );
  if (response.hostIssue === "receipt-storage")
    check(
      response.observedCommitted !== undefined,
      "Receipt-storage requires its separately observed author fact.",
    );
  if (response.contentIds !== undefined)
    check(
      command.state === "committed" && command.projectionState === "projected",
      "Catalog deliveries require the actual completed Host projection.",
    );
  if (response.result !== undefined || response.contractIssue !== undefined)
    check(
      command.state === "committed" || response.observedCommitted !== undefined,
      "Output belongs only to an actual durable or separately observed author commit.",
    );
  const { result: rawResult, ...facts } = response;
  if (rawResult !== undefined) {
    const result = parseProtocolValue(rawResult);
    if (response.contractIssue !== "invalid-output")
      validateOperationValueForDefinition(
        context.definition,
        operation.outputSchema,
        result,
      );
    return { ...facts, command, result };
  }
  return { ...facts, command };
}

export function parseBrowserResult<M extends BrowserMethod>(
  request: BrowserRequestFor<M>,
  input: unknown,
  context: BrowserContext,
): BrowserResultMap[M];
export function parseBrowserResult(
  request: BrowserRequest,
  input: unknown,
  context: BrowserContext,
): BrowserResultMap[BrowserMethod];
export function parseBrowserResult(
  request: BrowserRequest,
  input: unknown,
  context: BrowserContext,
): BrowserResultMap[BrowserMethod] {
  const raw = detached(input);
  switch (request.method) {
    case "ready": {
      const next = parseBrowserContext(raw);
      same(next.authority, context.authority);
      same(next.definition, context.definition);
      check(
        next.view.id === context.view.id &&
          next.view.bindingRevision === context.view.bindingRevision,
        "Ready cannot retarget an existing browser instance.",
      );
      return next;
    }
    case "invoke": {
      const operation = context.definition.operations.find(
        (item) => item.id === request.operationId,
      );
      check(operation, "Operation is absent from the exact definition.");
      if (operation.effect === "read") {
        check(request.commandId === null, "Read has no command.");
        const response = parseInvokeResponse(raw, "read", {
          authority: context.authority,
          operationId: request.operationId,
        });
        validateOperationValueForDefinition(
          context.definition,
          operation.outputSchema,
          response.result,
        );
        return response;
      }
      check(
        request.commandId !== null,
        "Write requires its original command ID.",
      );
      const response = commandResult(raw, request.commandId, context);
      check(
        response.command.operationId === request.operationId &&
          response.command.effect === operation.effect,
        "Command result belongs to another operation.",
      );
      return response;
    }
    case "readObject": {
      const response = parseObjectReadResponse(raw);
      same(response.authority, context.authority);
      same(response.object, request.object);
      check(
        domainObjectContentBytes(response.content) <= request.maxBytes,
        "Object exceeds the requested bounded read.",
      );
      return response;
    }
    case "openObject": {
      const response = z
        .object({ opened: z.literal(true), object: resource })
        .strict()
        .parse(raw);
      same(response.object, request.object);
      return response;
    }
    case "compose":
      return z
        .object({ prepared: z.literal(true) })
        .strict()
        .parse(raw);
    case "saveState": {
      const response = z
        .object({ revision, state: z.unknown() })
        .strict()
        .parse(raw);
      const state = parseViewNavigationState(
        response.state,
        context.definition.format === "morphz-cognitive-app/v1.1",
      );
      check(
        response.revision === request.expectedRevision + 1,
        "Saved view revision must acknowledge its exact CAS.",
      );
      same(state, request.state);
      return { revision: response.revision, state };
    }
    case "bindProject": {
      return z
        .discriminatedUnion("status", [
          z
            .object({
              status: z.literal("bound"),
              projectId: id,
              projectTitle: z.string().min(1).max(200),
              linkId: id,
            })
            .strict(),
          z.object({ status: z.literal("unbound") }).strict(),
          z.object({ status: z.literal("cancelled") }).strict(),
        ])
        .parse(raw);
    }
    case "commandStatus": {
      const command = parseBrowserCommandFacts(raw);
      check(
        command.commandId === request.commandId,
        "Status belongs to another command.",
      );
      const operation = context.definition.operations.find(
        (item) => item.id === command.operationId,
      );
      check(
        operation && operation.effect === command.effect,
        "Status is outside the exact view definition.",
      );
      return command;
    }
    case "recoverReceipt":
      return commandResult(raw, request.commandId, context);
    case "privateStore": {
      if (request.action === "get") {
        return raw === null ? null : parsePrivateStoreEntry(raw);
      }
      if (request.action === "set") {
        return parsePrivateStoreEntry(raw);
      }
      if (request.action === "delete") {
        return z.object({ deleted: z.boolean() }).strict().parse(raw);
      }
      const page = z
        .object({
          entries: z.array(z.unknown()).max(100),
          nextCursor: z.string().min(1).max(200).nullable(),
        })
        .strict()
        .parse(raw);
      return {
        entries: page.entries.map((entry) => parsePrivateStoreEntry(entry)),
        nextCursor: page.nextCursor,
      };
    }
    case "capabilityCall":
    case "blobs":
    case "asyncJobs":
      return parseWireJson(raw);
    case "setToolbarActions":
    case "setSurfaceContext":
    case "setInspectorPanel":
      return z.object({ updated: z.literal(true) }).strict().parse(raw);
    case "copyText":
      return z.object({ copied: z.boolean() }).strict().parse(raw);
    case "discussions": {
      if (request.action === "list") {
        const page = z
          .object({
            enabled: z.boolean(),
            items: z.array(browserDiscussionSummaryShape).max(50),
            nextCursor: discussionCursorShape.nullable(),
          })
          .strict()
          .parse(raw);
        return {
          enabled: page.enabled,
          items: page.items.map((item) => {
            const { locator, ...rest } = item;
            return locator !== undefined
              ? { ...rest, locator: parseBoundedOpaqueLocator(locator) }
              : rest;
          }),
          nextCursor: page.nextCursor,
        };
      }
      return z.object({ opened: z.boolean() }).strict().parse(raw);
    }
  }
}

export const browserHostErrorCodes = Object.freeze([
  "invalid",
  "forbidden",
  "not_found",
  "conflict",
  "busy",
  "unavailable",
  "contract",
] as const);
export type BrowserHostErrorCode = (typeof browserHostErrorCodes)[number];
const errorShape = z
  .object({ code: z.enum(browserHostErrorCodes), commandId: id.optional() })
  .strict();
const messageShape = z.union([
  z.object({ type: z.literal(`${cognitiveBrowserProtocol}:connect`) }).strict(),
  z
    .object({
      type: z.literal(`${cognitiveBrowserProtocol}:init`),
      channel: uuid,
      context: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal(`${cognitiveBrowserProtocol}:retire`),
      channel: uuid,
    })
    .strict(),
  z
    .object({
      type: z.literal(`${cognitiveBrowserProtocol}:request`),
      channel: uuid,
      requestId: uuid,
      request: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal(`${cognitiveBrowserProtocol}:response`),
      channel: uuid,
      requestId: uuid,
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal(`${cognitiveBrowserProtocol}:response`),
      channel: uuid,
      requestId: uuid,
      ok: z.literal(false),
      error: errorShape,
    })
    .strict(),
  z
    .object({
      type: z.literal(`${cognitiveBrowserProtocol}:event`),
      channel: uuid,
      event: appInvalidationMessageShape,
    })
    .strict(),
  z
    .object({
      type: z.literal(`${cognitiveBrowserProtocol}:toolbarAction`),
      channel: uuid,
      actionId: opaque,
    })
    .strict(),
  z
    .object({
      type: z.literal(`${cognitiveBrowserProtocol}:inspectorAction`),
      channel: uuid,
      actionId: opaque,
      itemId: id.optional(),
    })
    .strict(),
]);
export type BrowserMessage =
  | Exclude<
      z.infer<typeof messageShape>,
      { type: "morphz-cognitive-ui/v1:init" | "morphz-cognitive-ui/v1:request" }
    >
  | {
      readonly type: "morphz-cognitive-ui/v1:init";
      readonly channel: string;
      readonly context: BrowserContext;
    }
  | {
      readonly type: "morphz-cognitive-ui/v1:request";
      readonly channel: string;
      readonly requestId: string;
      readonly request: BrowserRequest;
    };
export function parseBrowserMessage(input: unknown): BrowserMessage {
  const message = messageShape.parse(detached(input));
  if (message.type === "morphz-cognitive-ui/v1:init")
    return { ...message, context: parseBrowserContext(message.context) };
  if (message.type === "morphz-cognitive-ui/v1:request")
    return { ...message, request: requestWire(message.request) };
  return message;
}
