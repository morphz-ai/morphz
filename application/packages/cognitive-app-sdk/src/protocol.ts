import { z } from "zod";

// Author wire data only. This module installs nothing and grants no authority.
export const cognitiveAppFormat = "morphz-cognitive-app/v1" as const;
export const cognitiveAppV1Format = "morphz-cognitive-app/v1.1" as const;
export const domainProtocol = "morphz-domain/v1" as const;
export const jsonSchemaDialect =
  "https://json-schema.org/draft/2020-12/schema" as const;
export const protocolLimits = Object.freeze({
  definitionBytes: 256 * 1024,
  schemaBytes: 16 * 1024,
  schemaDepth: 16,
  schemaProperties: 128,
  enumValues: 128,
  operations: 128,
  resources: 32,
  resourceBytes: 32 * 1024,
  referenceLength: 200,
  valueBytes: 256 * 1024,
  valueDepth: 32,
  valueNodes: 16384,
} as const);

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
type SchemaMetadata = {
  readonly $schema?: typeof jsonSchemaDialect;
  readonly title?: string;
  readonly description?: string;
  readonly enum?: readonly JsonValue[];
};
/** Deliberately finite 2020-12 subset, not a general JSON Schema evaluator. */
export type JsonSchema = SchemaMetadata &
  (
    | {
        readonly type: "string";
        readonly minLength?: number;
        readonly maxLength?: number;
      }
    | {
        readonly type: "number" | "integer";
        readonly minimum?: number;
        readonly maximum?: number;
      }
    | { readonly type: "boolean" | "null" }
    | {
        readonly type: "array";
        readonly items: JsonSchema;
        readonly minItems?: number;
        readonly maxItems?: number;
      }
    | {
        readonly type: "object";
        readonly properties: Readonly<Record<string, JsonSchema>>;
        readonly required?: readonly string[];
        readonly additionalProperties: false;
      }
  );
export type OperationScope = "project" | "objects";
export type ExtendedOperationScope = OperationScope | "workspace";
export type TrustTier = "air-gapped" | "connected";
export type OperationAuthority =
  | "human-only"
  | "foreground-delegable"
  | "autonomous-allowed";
export type ConversationReadTier = "none" | "app-scoped" | "project" | "all";
export type CognitiveAppCapability =
  | "memory:read"
  | "conversation:read:app-scoped"
  | "conversation:read:project"
  | "conversation:read:all"
  | "execution:read"
  | "objects:read"
  | "projects:read"
  | "tasks:read"
  | "tasks:write"
  | "storage:private"
  | "storage:blobs"
  | "desktop:file-pick"
  | "desktop:export"
  | "workspace:fs"
  | "workspace:git"
  | "workspace:checkpoint"
  | "runtime:cognitive-version"
  | "sharing:manage"
  | "channels:bind";
export type CognitiveAppRuntimeMode =
  | "sandbox-only"
  | "local-ipc"
  | "remote-https";
export type ShellSlotDeclarations = {
  readonly sidebar?: {
    readonly enabled: boolean;
    readonly title?: string;
    readonly maxPageSize?: number;
  };
  readonly inspector?: {
    readonly enabled: boolean;
    readonly title: string;
    readonly icon:
      | "activity"
      | "annotations"
      | "outline"
      | "book"
      | "layers"
      | "code";
  };
  readonly toolbar?: { readonly maxActions?: number };
  readonly composer?: { readonly association: "none" | "app" | "object" };
};
export type UiAssetEntry = {
  readonly path: string;
  readonly mediaType: string;
  readonly sha256: string;
  readonly byteLength: number;
};
export type OperationBusinessReason = {
  readonly code: string;
  readonly field?: string;
  readonly detail?: string;
};
export type AsyncCommandProgress = {
  readonly state:
    | "accepted"
    | "running"
    | "committed"
    | "rejected"
    | "cancelled";
  readonly percent?: number;
  readonly message?: string;
  readonly cursor?: string;
  readonly reason?: OperationBusinessReason;
  readonly result?: JsonValue;
};
/** Optional author discovery hint. Selecting it prepares editable user text,
 * never permission, system instructions or automatic operation execution. */
export type OperationCompose = {
  readonly kind: "create";
  readonly label: string;
  readonly prompt?: string;
};
export type OperationDefinition = {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly effect: "read" | "write" | "execute";
  readonly scope: OperationScope;
  readonly authority?: OperationAuthority;
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
  readonly compose?: OperationCompose;
};
export type OperationResourceReference = {
  readonly objectId: string;
  readonly versionRef: string;
};
export type CognitiveAppDefinition = {
  readonly format: typeof cognitiveAppFormat;
  readonly protocol: typeof domainProtocol;
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly description: string;
  readonly icon: "layers" | "document" | "globe" | "code" | "book" | "film";
  readonly iconImage?: string;
  readonly harness: { readonly id: string; readonly version: string } | null;
  readonly ui: {
    readonly packageVersion: string;
    readonly sha256: string;
  } | null;
  readonly operations: readonly OperationDefinition[];
};

export class CognitiveAppProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CognitiveAppProtocolError";
  }
}
function requireCondition(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new CognitiveAppProtocolError(message);
}
/** Exact text safe for raw SQL/UTF-8 identity and metadata carriers. This does
 * not constrain JSON business data, trim whitespace or normalize Unicode.
 */
export function isPortableText(input: unknown): input is string {
  if (typeof input !== "string") return false;
  for (let index = 0; index < input.length; index++) {
    const unit = input.charCodeAt(index);
    if (unit === 0) return false;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = input.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}
/** Field-specific length/nonempty checks remain with each bounded schema. */
export function parsePortableText(input: unknown): string {
  requireCondition(
    isPortableText(input),
    "Persistent text must contain no NUL or unpaired UTF-16 surrogate.",
  );
  return input;
}
const portableText = z.string().refine(isPortableText, {
  error: "Persistent text must contain no NUL or unpaired UTF-16 surrogate.",
});
const own = (object: object, key: string) => Object.hasOwn(object, key);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Inspect own data without serializing containers or invoking accessors/toJSON.
 * UTF-8 accounting equals JSON.stringify for accepted data; nodes count every
 * actual value (including the root), not property-name strings.
 */
function requireJson(
  value: unknown,
  budget: { bytes: number; label: string; depth?: number; nodes?: number },
): asserts value is JsonValue {
  const active = new Set<object>();
  const stack: Array<{ value: unknown; depth: number; leaving?: boolean }> = [
    { value, depth: 1 },
  ];
  let bytes = 0,
    nodes = 0;
  const addBytes = (count: number) => {
    bytes += count;
    requireCondition(
      bytes <= budget.bytes,
      `${budget.label} exceeds its ${budget.bytes}-byte UTF-8 budget.`,
    );
  };
  const scalarBytes = (scalar: null | boolean | number | string) =>
    new TextEncoder().encode(JSON.stringify(scalar)).byteLength;
  while (stack.length) {
    const item = stack.pop()!;
    const current = item.value;
    if (item.leaving) {
      active.delete(current as object);
      continue;
    }
    nodes++;
    requireCondition(
      budget.nodes === undefined || nodes <= budget.nodes,
      `${budget.label} exceeds its JSON node budget.`,
    );
    requireCondition(
      budget.depth === undefined || item.depth <= budget.depth,
      `${budget.label} exceeds its JSON depth budget (root=1).`,
    );
    if (
      current === null ||
      typeof current === "string" ||
      typeof current === "boolean"
    ) {
      addBytes(scalarBytes(current));
      continue;
    }
    if (typeof current === "number") {
      requireCondition(
        Number.isFinite(current),
        "JSON numbers must be finite.",
      );
      addBytes(scalarBytes(current));
      continue;
    }
    requireCondition(
      typeof current === "object" && current !== null,
      "Only JSON values are supported.",
    );
    const array = Array.isArray(current);
    const prototype = Object.getPrototypeOf(current);
    requireCondition(
      array
        ? prototype === Array.prototype
        : prototype === Object.prototype || prototype === null,
      "Only plain JSON objects and arrays are supported.",
    );
    requireCondition(!active.has(current), "JSON cycles are not supported.");
    active.add(current);
    stack.push({ value: current, depth: item.depth, leaving: true });
    addBytes(2);
    if (array) addBytes(Math.max(0, current.length - 1));
    const keys = Reflect.ownKeys(current);
    if (array)
      requireCondition(
        keys.length === current.length + 1,
        "JSON arrays must be dense and have no extra properties.",
      );
    else addBytes(Math.max(0, keys.length - 1));
    for (const key of keys) {
      requireCondition(
        typeof key === "string",
        "JSON symbol keys are not supported.",
      );
      if (array && key === "length") continue;
      if (!array) addBytes(scalarBytes(key) + 1);
      if (array)
        requireCondition(
          /^(0|[1-9]\d*)$/.test(key) && Number(key) < current.length,
          "JSON arrays must contain only indexed items.",
        );
      const descriptor = Object.getOwnPropertyDescriptor(current, key)!;
      requireCondition(
        descriptor.enumerable && own(descriptor, "value"),
        "JSON must contain only enumerable own data properties.",
      );
      stack.push({ value: descriptor.value, depth: item.depth + 1 });
    }
  }
}

/** A fixed safety budget for actual operation parameters/results, not a schema. */
export function parseProtocolValue(input: unknown): JsonValue {
  requireJson(input, {
    bytes: protocolLimits.valueBytes,
    label: "Value",
    depth: protocolLimits.valueDepth,
    nodes: protocolLimits.valueNodes,
  });
  return input;
}

/** Wire framing budget; a successful parse does not establish any authority. */
export function parseWireJson(input: unknown): JsonValue {
  requireJson(input, {
    bytes: 512 * 1024,
    label: "Wire",
    depth: 40,
    nodes: 32768,
  });
  return input;
}

/** Fixed installation carrier only. HTML and definition retain their own
 * smaller exact limits; JSON escaping must not silently shrink valid UI bytes.
 */
export function parseUiInstallJson(input: unknown): JsonValue {
  requireJson(input, {
    bytes: 8 * 1024 * 1024,
    label: "UI installation",
    depth: 40,
    nodes: 32768,
  });
  return input;
}

function sameJson(left: JsonValue, right: JsonValue): boolean {
  const pairs: Array<readonly [JsonValue, JsonValue]> = [[left, right]];
  while (pairs.length) {
    const [a, b] = pairs.pop()!;
    if (a === b) continue;
    if (
      a === null ||
      b === null ||
      typeof a !== "object" ||
      typeof b !== "object"
    )
      return false;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
        return false;
      for (let index = 0; index < a.length; index++)
        pairs.push([a[index]!, b[index]!]);
    } else {
      const first = a as { readonly [key: string]: JsonValue };
      const second = b as { readonly [key: string]: JsonValue };
      const keys = Object.keys(first);
      if (keys.length !== Object.keys(second).length) return false;
      for (const key of keys) {
        if (!own(second, key)) return false;
        pairs.push([first[key]!, second[key]!]);
      }
    }
  }
  return true;
}
function matchesType(type: string, value: unknown) {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return record(value);
    default:
      return false;
  }
}
const metadataKeys = ["type", "$schema", "title", "description", "enum"];
const typeKeys: Record<string, readonly string[]> = {
  string: ["minLength", "maxLength"],
  number: ["minimum", "maximum"],
  integer: ["minimum", "maximum"],
  boolean: [],
  null: [],
  array: ["items", "minItems", "maxItems"],
  object: ["properties", "required", "additionalProperties"],
};

/** Reject every unsupported keyword, including those adjacent to an enum. */
export function parseOperationSchema(input: unknown): JsonSchema {
  requireJson(input, { bytes: protocolLimits.schemaBytes, label: "Schema" });
  let propertyCount = 0;
  function visit(value: unknown, depth: number, path: string) {
    requireCondition(
      depth <= protocolLimits.schemaDepth,
      `${path}: schema depth exceeds 16 (root=1).`,
    );
    requireCondition(record(value), `${path}: schema must be an object.`);
    const type = value.type;
    requireCondition(
      typeof type === "string" && own(typeKeys, type),
      `${path}: unsupported or missing schema type.`,
    );
    const allowed = new Set([...metadataKeys, ...typeKeys[type]!]);
    for (const key of Object.keys(value))
      requireCondition(
        allowed.has(key),
        `${path}: unsupported schema keyword ${key}.`,
      );
    if (own(value, "$schema"))
      requireCondition(
        depth === 1 && value.$schema === jsonSchemaDialect,
        `${path}: $schema is allowed only at the root with the canonical 2020-12 URI.`,
      );
    for (const key of ["title", "description"])
      if (own(value, key))
        requireCondition(
          typeof value[key] === "string",
          `${path}: ${key} must be a string.`,
        );
    if (own(value, "enum")) {
      requireCondition(
        Array.isArray(value.enum) &&
          value.enum.length > 0 &&
          value.enum.length <= protocolLimits.enumValues,
        `${path}: enum must contain 1..128 values.`,
      );
      const values = value.enum as JsonValue[];
      for (let index = 0; index < values.length; index++) {
        requireCondition(
          matchesType(type, values[index]),
          `${path}: enum value must match ${type}.`,
        );
        requireCondition(
          !values
            .slice(0, index)
            .some((prior) => sameJson(prior, values[index]!)),
          `${path}: duplicate enum value.`,
        );
      }
    }
    const bounded = (minimum: string, maximum: string, integer: boolean) => {
      for (const key of [minimum, maximum])
        if (own(value, key))
          requireCondition(
            typeof value[key] === "number" &&
              Number.isFinite(value[key]) &&
              (!integer || (Number.isInteger(value[key]) && value[key] >= 0)),
            `${path}: invalid ${key}.`,
          );
      if (own(value, minimum) && own(value, maximum))
        requireCondition(
          (value[minimum] as number) <= (value[maximum] as number),
          `${path}: minimum exceeds maximum.`,
        );
    };
    if (type === "string") bounded("minLength", "maxLength", true);
    if (type === "number" || type === "integer")
      bounded("minimum", "maximum", false);
    if (type === "array") {
      bounded("minItems", "maxItems", true);
      requireCondition(
        own(value, "items"),
        `${path}: array items schema is required.`,
      );
      visit(value.items, depth + 1, `${path}.items`);
    }
    if (type === "object") {
      requireCondition(
        record(value.properties),
        `${path}: object properties are required.`,
      );
      requireCondition(
        value.additionalProperties === false,
        `${path}: additionalProperties must be false.`,
      );
      const keys = Object.keys(value.properties);
      propertyCount += keys.length;
      requireCondition(
        propertyCount <= protocolLimits.schemaProperties,
        `${path}: cumulative schema properties exceed 128.`,
      );
      if (own(value, "required")) {
        requireCondition(
          Array.isArray(value.required) &&
            value.required.every(
              (key) =>
                typeof key === "string" && own(value.properties as object, key),
            ),
          `${path}: required must name declared properties.`,
        );
        requireCondition(
          new Set(value.required).size === value.required.length,
          `${path}: duplicate required property.`,
        );
      }
      for (const key of keys)
        visit(value.properties[key], depth + 1, `${path}.properties.${key}`);
    }
  }
  visit(input, 1, "$schema");
  return input as JsonSchema;
}

/** Pure validation: preserve the actual value, with no defaults or coercion. */
export function validateOperationValue(
  schemaInput: unknown,
  value: unknown,
): JsonValue {
  const schema = parseOperationSchema(schemaInput);
  const actualValue = parseProtocolValue(value);
  function visit(current: JsonSchema, actual: JsonValue, path: string) {
    requireCondition(
      matchesType(current.type, actual),
      `${path}: value must match ${current.type}.`,
    );
    if (current.enum)
      requireCondition(
        current.enum.some((allowed) => sameJson(allowed, actual)),
        `${path}: value is not in enum.`,
      );
    switch (current.type) {
      case "string": {
        const length = [...(actual as string)].length;
        requireCondition(
          current.minLength === undefined || length >= current.minLength,
          `${path}: string is too short.`,
        );
        requireCondition(
          current.maxLength === undefined || length <= current.maxLength,
          `${path}: string is too long.`,
        );
        break;
      }
      case "number":
      case "integer":
        requireCondition(
          current.minimum === undefined ||
            (actual as number) >= current.minimum,
          `${path}: number is below minimum.`,
        );
        requireCondition(
          current.maximum === undefined ||
            (actual as number) <= current.maximum,
          `${path}: number is above maximum.`,
        );
        break;
      case "array": {
        const items = actual as readonly JsonValue[];
        requireCondition(
          current.minItems === undefined || items.length >= current.minItems,
          `${path}: array is too short.`,
        );
        requireCondition(
          current.maxItems === undefined || items.length <= current.maxItems,
          `${path}: array is too long.`,
        );
        items.forEach((item, index) =>
          visit(current.items, item, `${path}[${index}]`),
        );
        break;
      }
      case "object": {
        const object = actual as { readonly [key: string]: JsonValue };
        for (const key of current.required ?? [])
          requireCondition(
            own(object, key),
            `${path}: missing required property ${key}.`,
          );
        for (const key of Object.keys(object)) {
          requireCondition(
            own(current.properties, key),
            `${path}: undeclared property ${key}.`,
          );
          visit(current.properties[key]!, object[key]!, `${path}.${key}`);
        }
        break;
      }
    }
  }
  visit(schema, actualValue, "$value");
  return actualValue;
}

const name = portableText
  .min(1)
  .max(100)
  .refine((value) => value.trim().length > 0);
const exactVersion = z
  .string()
  .max(100)
  .regex(/^\d+\.\d+\.\d+$/);
const reference = portableText.min(1).max(protocolLimits.referenceLength);
const operationShape = z
  .object({
    id: reference,
    title: name,
    description: portableText.max(500),
    effect: z.enum(["read", "write", "execute"]),
    scope: z.enum(["project", "objects"]),
    inputSchema: z.unknown(),
    outputSchema: z.unknown(),
    compose: z
      .object({
        kind: z.literal("create"),
        label: name,
        prompt: portableText
          .min(1)
          .max(500)
          .refine((value) => value.trim().length > 0)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const definitionShape = z
  .object({
    format: z.literal(cognitiveAppFormat),
    protocol: z.literal(domainProtocol),
    id: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
    version: exactVersion,
    title: name,
    description: portableText.max(500),
    icon: z.enum(["layers", "document", "globe", "code", "book", "film"]),
    iconImage: z
      .string()
      .max(180000)
      .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/)
      .optional(),
    harness: z.object({ id: name, version: name }).strict().nullable(),
    ui: z
      .object({
        packageVersion: exactVersion,
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .nullable(),
    operations: z.array(operationShape).max(protocolLimits.operations),
  })
  .strict();

/** The definition's version identity is declaration data, not an installation. */
export function parseCognitiveAppDefinition(
  input: unknown,
): CognitiveAppDefinition {
  requireJson(input, {
    bytes: protocolLimits.definitionBytes,
    label: "Definition",
  });
  const definition = definitionShape.parse(input);
  requireCondition(
    new Set(definition.operations.map((operation) => operation.id)).size ===
      definition.operations.length,
    "Operation IDs must be unique.",
  );
  requireCondition(
    definition.operations.every(
      (operation) =>
        operation.compose === undefined ||
        (operation.scope === "project" && operation.effect !== "read"),
    ),
    "Creation compose hints require a project-scoped write or execute operation.",
  );
  requireCondition(
    definition.ui === null ||
      definition.ui.packageVersion === definition.version,
    "UI packageVersion must equal the cognitive application version in v1.",
  );
  return {
    ...definition,
    operations: definition.operations.map((operation) => ({
      ...operation,
      inputSchema: parseOperationSchema(operation.inputSchema),
      outputSchema: parseOperationSchema(operation.outputSchema),
    })),
  };
}

/** Explicit resources do not prove existence, ownership or authorization. */
export function parseOperationResources(
  scope: ExtendedOperationScope,
  input: unknown,
): readonly OperationResourceReference[] {
  z.enum(["workspace", "project", "objects"]).parse(scope);
  requireJson(input, {
    bytes: protocolLimits.resourceBytes,
    label: "Resources",
  });
  const resources = z
    .array(z.object({ objectId: reference, versionRef: reference }).strict())
    .max(protocolLimits.resources)
    .parse(input);
  requireCondition(
    scope !== "objects" || resources.length > 0,
    "Objects scope requires explicit resources.",
  );
  requireCondition(
    new Set(resources.map((resource) => resource.objectId)).size ===
      resources.length,
    "Resource object IDs must be unique.",
  );
  return resources;
}

export const v1UiAssetLimits = Object.freeze({
  maxAssetBytes: 10_000_000,
  maxTotalBytes: 64 * 1024 * 1024,
  maxAssets: 256,
} as const);

export const v1BlobLimits = Object.freeze({
  maxBlobBytes: 512 * 1024 * 1024,
  maxRangeChunkBytes: 1024 * 1024,
  maxFileNameLength: 255,
  maxBlobsPageSize: 100,
} as const);

export type CognitiveAppUiSandboxCapability = "wasm" | "worker";
export type CognitiveAppUiMode = "inline" | "multi-asset";
export type CognitiveAppLifecycleHooks = {
  readonly onArchive?: string;
  readonly onUnarchive?: string;
  readonly onDelete?: string;
};

export type ExtendedOperationDefinition = {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly effect: "read" | "write" | "execute";
  readonly scope: ExtendedOperationScope;
  readonly authority?: OperationAuthority;
  readonly async?: boolean;
  readonly inputSchema: JsonValue;
  readonly outputSchema: JsonValue;
  readonly compose?: OperationCompose;
};

export type CognitiveAppManifestV1 = {
  readonly format: typeof cognitiveAppFormat | typeof cognitiveAppV1Format;
  readonly protocol: typeof domainProtocol;
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly description: string;
  readonly icon: "layers" | "document" | "globe" | "code" | "book" | "film";
  readonly iconImage?: string;
  readonly trustTier: TrustTier;
  readonly runtimeMode?: CognitiveAppRuntimeMode;
  readonly capabilities: readonly CognitiveAppCapability[];
  readonly shellSlots?: ShellSlotDeclarations;
  readonly handlesMediaTypes?: readonly string[];
  readonly searchOperationId?: string;
  readonly lifecycleHooks?: CognitiveAppLifecycleHooks;
  readonly harness: { readonly id: string; readonly version: string } | null;
  readonly ui: {
    readonly packageVersion: string;
    readonly sha256: string;
    readonly entry?: string;
    readonly mode?: CognitiveAppUiMode;
    readonly sandboxCapabilities?: readonly CognitiveAppUiSandboxCapability[];
    readonly assets?: readonly UiAssetEntry[];
  } | null;
  readonly operations: readonly ExtendedOperationDefinition[];
};

/** Selects v1.1 relaxed schema validation or frozen v1 validation by manifest format. */
export function validateOperationValueForDefinition(
  definition: { readonly format?: string },
  schema: JsonValue,
  input: unknown,
): JsonValue {
  return definition.format === cognitiveAppV1Format
    ? validateOperationValueV1(schema, input)
    : validateOperationValue(schema, input);
}

/** Resolves effective invocation authority without loosening read/write defaults. */
export function resolveOperationAuthority(operation: {
  readonly effect: "read" | "write" | "execute";
  readonly authority?: OperationAuthority;
}): OperationAuthority {
  if (operation.authority) return operation.authority;
  return operation.effect === "read"
    ? "autonomous-allowed"
    : "foreground-delegable";
}

function isSafeRegexPattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > 200) return false;
  // Reject classic nested-quantifier ReDoS constructs statically before RegExp compilation.
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern)) return false;
  if (/(\.\*|\.\+)[+*]/.test(pattern)) return false;
  try {
    new RegExp(pattern, "u");
    return true;
  } catch {
    return false;
  }
}

const v1MetadataKeys = new Set([
  "type",
  "$schema",
  "$defs",
  "title",
  "description",
  "enum",
]);
const v1TypeKeys: Record<string, readonly string[]> = {
  string: ["minLength", "maxLength", "pattern"],
  number: ["minimum", "maximum"],
  integer: ["minimum", "maximum"],
  boolean: [],
  null: [],
  array: ["items", "minItems", "maxItems"],
  object: ["properties", "required", "additionalProperties"],
};

/** Relaxed SDK v1.1 JSON Schema parser: preserves strict depth/property/byte budgets
 * while allowing non-recursive local `$defs`/`$ref`, deterministic `oneOf` (<=16), and safe `pattern`. */
export function parseOperationSchemaV1(input: unknown): JsonValue {
  requireJson(input, { bytes: protocolLimits.schemaBytes, label: "Schema" });
  requireCondition(record(input), "$schema: schema must be an object.");
  let propertyCount = 0;
  const defs = own(input, "$defs") ? input.$defs : undefined;
  if (defs !== undefined) {
    requireCondition(record(defs), "$schema.$defs: $defs must be an object.");
    requireCondition(
      Object.keys(defs).length <= 32,
      "$schema.$defs: exceeds 32 definitions.",
    );
  }
  const resolvingDefs = new Set<string>();
  const validatedDefs = new Set<string>();

  function resolveRef(refValue: unknown, path: string): Record<string, unknown> {
    requireCondition(
      typeof refValue === "string" && refValue.startsWith("#/$defs/"),
      `${path}: $ref must target local #/$defs/<name>.`,
    );
    const defName = refValue.slice("#/$defs/".length);
    requireCondition(
      /^[A-Za-z0-9_-]{1,64}$/.test(defName),
      `${path}: invalid $defs target name.`,
    );
    const defsObj = record(defs) ? defs : null;
    requireCondition(
      defsObj !== null && own(defsObj, defName) && record(defsObj[defName]),
      `${path}: missing $defs target ${defName}.`,
    );
    requireCondition(
      !resolvingDefs.has(defName),
      `${path}: recursive $ref cycle detected at ${defName}.`,
    );
    const target = defsObj[defName] as Record<string, unknown>;
    if (!validatedDefs.has(defName)) {
      resolvingDefs.add(defName);
      visit(target, 2, `#/$defs/${defName}`);
      resolvingDefs.delete(defName);
      validatedDefs.add(defName);
    }
    return target;
  }

  function visit(value: unknown, depth: number, path: string) {
    requireCondition(
      depth <= protocolLimits.schemaDepth,
      `${path}: schema depth exceeds 16 (root=1).`,
    );
    requireCondition(record(value), `${path}: schema must be an object.`);
    if (own(value, "$schema"))
      requireCondition(
        depth === 1 && value.$schema === jsonSchemaDialect,
        `${path}: $schema is allowed only at the root with the canonical 2020-12 URI.`,
      );
    if (own(value, "$defs")) {
      requireCondition(depth === 1, `${path}: $defs is only allowed at root.`);
    }
    if (own(value, "$ref")) {
      const allowedRefKeys =
        depth === 1
          ? new Set(["$ref", "$schema", "$defs", "title", "description"])
          : new Set(["$ref", "title", "description"]);
      for (const k of Object.keys(value)) {
        requireCondition(
          allowedRefKeys.has(k),
          `${path}: $ref cannot be combined with keyword ${k}.`,
        );
      }
      resolveRef(value.$ref, path);
      return;
    }
    if (own(value, "oneOf")) {
      const allowedOneOfKeys =
        depth === 1
          ? new Set(["oneOf", "$schema", "$defs", "title", "description"])
          : new Set(["oneOf", "title", "description"]);
      for (const k of Object.keys(value)) {
        requireCondition(
          allowedOneOfKeys.has(k),
          `${path}: oneOf cannot be combined with keyword ${k}.`,
        );
      }
      requireCondition(
        Array.isArray(value.oneOf) &&
          value.oneOf.length >= 1 &&
          value.oneOf.length <= 16,
        `${path}: oneOf must contain 1..16 branch schemas.`,
      );
      value.oneOf.forEach((branch, index) =>
        visit(branch, depth + 1, `${path}.oneOf[${index}]`),
      );
      return;
    }

    const type = value.type;
    requireCondition(
      typeof type === "string" && own(v1TypeKeys, type),
      `${path}: unsupported or missing schema type.`,
    );
    const allowed = new Set([...v1MetadataKeys, ...v1TypeKeys[type]!]);
    for (const key of Object.keys(value))
      requireCondition(
        allowed.has(key),
        `${path}: unsupported schema keyword ${key}.`,
      );
    for (const key of ["title", "description"])
      if (own(value, key))
        requireCondition(
          typeof value[key] === "string",
          `${path}: ${key} must be a string.`,
        );
    if (own(value, "enum")) {
      requireCondition(
        Array.isArray(value.enum) &&
          value.enum.length > 0 &&
          value.enum.length <= protocolLimits.enumValues,
        `${path}: enum must contain 1..128 values.`,
      );
      const values = value.enum as JsonValue[];
      for (let index = 0; index < values.length; index++) {
        requireCondition(
          matchesType(type, values[index]),
          `${path}: enum value must match ${type}.`,
        );
        requireCondition(
          !values
            .slice(0, index)
            .some((prior) => sameJson(prior, values[index]!)),
          `${path}: duplicate enum value.`,
        );
      }
    }
    if (type === "string" && own(value, "pattern")) {
      requireCondition(
        typeof value.pattern === "string" && isSafeRegexPattern(value.pattern),
        `${path}: invalid or unsafe regex pattern.`,
      );
    }
    const bounded = (minimum: string, maximum: string, integer: boolean) => {
      for (const key of [minimum, maximum])
        if (own(value, key)) {
          const bound = value[key];
          requireCondition(
            typeof bound === "number" &&
              Number.isFinite(bound) &&
              (!integer || (Number.isInteger(bound) && bound >= 0)),
            `${path}: invalid ${key}.`,
          );
        }
      if (own(value, minimum) && own(value, maximum))
        requireCondition(
          (value[minimum] as number) <= (value[maximum] as number),
          `${path}: minimum exceeds maximum.`,
        );
    };
    if (type === "string") bounded("minLength", "maxLength", true);
    if (type === "number" || type === "integer")
      bounded("minimum", "maximum", false);
    if (type === "array") {
      bounded("minItems", "maxItems", true);
      requireCondition(
        own(value, "items"),
        `${path}: array items schema is required.`,
      );
      visit(value.items, depth + 1, `${path}.items`);
    }
    if (type === "object") {
      requireCondition(
        record(value.properties),
        `${path}: object properties are required.`,
      );
      requireCondition(
        value.additionalProperties === false,
        `${path}: additionalProperties must be false.`,
      );
      const keys = Object.keys(value.properties);
      propertyCount += keys.length;
      requireCondition(
        propertyCount <= protocolLimits.schemaProperties,
        `${path}: cumulative schema properties exceed 128.`,
      );
      if (own(value, "required")) {
        requireCondition(
          Array.isArray(value.required) &&
            value.required.every(
              (key) =>
                typeof key === "string" &&
                own(value.properties as object, key),
            ),
          `${path}: required must name declared properties.`,
        );
        requireCondition(
          new Set(value.required).size === value.required.length,
          `${path}: duplicate required property.`,
        );
      }
      for (const key of keys)
        visit(value.properties[key], depth + 1, `${path}.properties.${key}`);
    }
  }
  if (defs) {
    for (const defName of Object.keys(defs)) {
      if (!validatedDefs.has(defName)) {
        resolvingDefs.add(defName);
        visit(defs[defName], 2, `#/$defs/${defName}`);
        resolvingDefs.delete(defName);
        validatedDefs.add(defName);
      }
    }
  }
  visit(input, 1, "$schema");
  return input as JsonValue;
}

/** Pure SDK v1.1 value validator supporting non-recursive `$defs`/`$ref`, deterministic `oneOf`, and safe `pattern`. */
export function validateOperationValueV1(
  schemaInput: unknown,
  value: unknown,
): JsonValue {
  const root = parseOperationSchemaV1(schemaInput) as Record<string, unknown>;
  const actualValue = parseProtocolValue(value);
  const defs = (
    own(root, "$defs") && record(root.$defs) ? root.$defs : {}
  ) as Record<string, unknown>;

  function visit(
    current: Record<string, unknown>,
    actual: JsonValue,
    path: string,
    depth: number,
  ) {
    requireCondition(
      depth <= protocolLimits.schemaDepth + 8,
      `${path}: schema evaluation depth exceeded.`,
    );
    if (own(current, "$ref") && typeof current.$ref === "string") {
      const defName = current.$ref.slice("#/$defs/".length);
      const target = defs[defName] as Record<string, unknown>;
      visit(target, actual, path, depth + 1);
      return;
    }
    if (own(current, "oneOf") && Array.isArray(current.oneOf)) {
      let matched = 0;
      for (const branch of current.oneOf) {
        try {
          visit(branch as Record<string, unknown>, actual, path, depth + 1);
          matched++;
        } catch {
          /* try remaining branches */
        }
      }
      requireCondition(
        matched === 1,
        matched === 0
          ? `${path}: value does not match any oneOf branch.`
          : `${path}: value matches ${matched} oneOf branches (must match exactly 1).`,
      );
      return;
    }
    const type = current.type as string;
    requireCondition(
      matchesType(type, actual),
      `${path}: value must match ${type}.`,
    );
    if (Array.isArray(current.enum))
      requireCondition(
        (current.enum as JsonValue[]).some((allowed) =>
          sameJson(allowed, actual),
        ),
        `${path}: value is not in enum.`,
      );
    switch (type) {
      case "string": {
        const text = actual as string;
        const length = [...text].length;
        requireCondition(
          current.minLength === undefined ||
            length >= (current.minLength as number),
          `${path}: string is too short.`,
        );
        requireCondition(
          current.maxLength === undefined ||
            length <= (current.maxLength as number),
          `${path}: string is too long.`,
        );
        if (typeof current.pattern === "string") {
          requireCondition(
            new RegExp(current.pattern, "u").test(text),
            `${path}: string does not match required pattern.`,
          );
        }
        break;
      }
      case "number":
      case "integer":
        requireCondition(
          current.minimum === undefined ||
            (actual as number) >= (current.minimum as number),
          `${path}: number is below minimum.`,
        );
        requireCondition(
          current.maximum === undefined ||
            (actual as number) <= (current.maximum as number),
          `${path}: number is above maximum.`,
        );
        break;
      case "array": {
        const items = actual as readonly JsonValue[];
        requireCondition(
          current.minItems === undefined ||
            items.length >= (current.minItems as number),
          `${path}: array is too short.`,
        );
        requireCondition(
          current.maxItems === undefined ||
            items.length <= (current.maxItems as number),
          `${path}: array is too long.`,
        );
        const itemSchema = current.items as Record<string, unknown>;
        items.forEach((item, index) =>
          visit(itemSchema, item, `${path}[${index}]`, depth + 1),
        );
        break;
      }
      case "object": {
        const object = actual as { readonly [key: string]: JsonValue };
        const props = current.properties as Record<
          string,
          Record<string, unknown>
        >;
        for (const key of (current.required as string[] | undefined) ?? [])
          requireCondition(
            own(object, key),
            `${path}: missing required property ${key}.`,
          );
        for (const key of Object.keys(object)) {
          requireCondition(
            own(props, key),
            `${path}: undeclared property ${key}.`,
          );
          visit(props[key]!, object[key]!, `${path}.${key}`, depth + 1);
        }
        break;
      }
    }
  }
  visit(root, actualValue, "$value", 1);
  return actualValue;
}

const capabilityEnum = z.enum([
  "memory:read",
  "conversation:read:app-scoped",
  "conversation:read:project",
  "conversation:read:all",
  "execution:read",
  "objects:read",
  "projects:read",
  "tasks:read",
  "tasks:write",
  "storage:private",
  "storage:blobs",
  "desktop:file-pick",
  "desktop:export",
  "workspace:fs",
  "workspace:git",
  "workspace:checkpoint",
  "runtime:cognitive-version",
  "sharing:manage",
  "channels:bind",
]);

const uiAssetShape = z
  .object({
    path: portableText
      .min(1)
      .max(300)
      .refine((value) => !value.startsWith("/") && !value.includes("..")),
    mediaType: portableText.min(1).max(120),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    byteLength: z
      .number()
      .int()
      .min(1)
      .max(v1UiAssetLimits.maxAssetBytes),
  })
  .strict();

const shellSlotsShape = z
  .object({
    sidebar: z
      .object({
        enabled: z.boolean(),
        title: name.optional(),
        maxPageSize: z.number().int().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
    inspector: z
      .object({
        enabled: z.boolean(),
        title: name,
        icon: z.enum([
          "activity",
          "annotations",
          "outline",
          "book",
          "layers",
          "code",
        ]),
      })
      .strict()
      .optional(),
    toolbar: z
      .object({
        maxActions: z.number().int().min(0).max(8).optional(),
      })
      .strict()
      .optional(),
    composer: z
      .object({
        association: z.enum(["none", "app", "object"]),
      })
      .strict()
      .optional(),
  })
  .strict();

const v11OperationShape = z
  .object({
    id: reference,
    title: name,
    description: portableText.max(500),
    effect: z.enum(["read", "write", "execute"]),
    scope: z.enum(["workspace", "project", "objects"]),
    authority: z
      .enum(["human-only", "foreground-delegable", "autonomous-allowed"])
      .optional(),
    async: z.boolean().optional(),
    inputSchema: z.unknown(),
    outputSchema: z.unknown(),
    compose: z
      .object({
        kind: z.literal("create"),
        label: name,
        prompt: portableText
          .min(1)
          .max(500)
          .refine((value) => value.trim().length > 0)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const mediaTypePattern =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/i;

const lifecycleHooksShape = z
  .object({
    onArchive: reference.optional(),
    onUnarchive: reference.optional(),
    onDelete: reference.optional(),
  })
  .strict();

const v11DefinitionShape = z
  .object({
    format: z.literal(cognitiveAppV1Format),
    protocol: z.literal(domainProtocol),
    id: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
    version: exactVersion,
    title: name,
    description: portableText.max(500),
    icon: z.enum(["layers", "document", "globe", "code", "book", "film"]),
    iconImage: z
      .string()
      .max(180000)
      .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/)
      .optional(),
    trustTier: z.enum(["air-gapped", "connected"]),
    runtimeMode: z
      .enum(["sandbox-only", "local-ipc", "remote-https"])
      .optional(),
    capabilities: z.array(capabilityEnum).max(32),
    shellSlots: shellSlotsShape.optional(),
    handlesMediaTypes: z
      .array(z.string().regex(mediaTypePattern))
      .max(32)
      .optional(),
    searchOperationId: reference.optional(),
    lifecycleHooks: lifecycleHooksShape.optional(),
    harness: z.object({ id: name, version: name }).strict().nullable(),
    ui: z
      .object({
        packageVersion: exactVersion,
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        entry: portableText.min(1).max(300).optional(),
        mode: z.enum(["inline", "multi-asset"]).optional(),
        sandboxCapabilities: z
          .array(z.enum(["wasm", "worker"]))
          .max(2)
          .optional(),
        assets: z
          .array(uiAssetShape)
          .min(1)
          .max(v1UiAssetLimits.maxAssets)
          .optional(),
      })
      .strict()
      .nullable(),
    operations: z.array(v11OperationShape).max(protocolLimits.operations),
  })
  .strict();

/** Validates either frozen v1 definitions or v1.1 definitions with trust-tier,
 * one-way data diode conflict checks, multi-asset UI packages, and relaxed schemas. */
export function parseCognitiveAppManifestV1(
  input: unknown,
): CognitiveAppManifestV1 {
  if (record(input) && input.format === cognitiveAppFormat) {
    const v1 = parseCognitiveAppDefinition(input);
    return {
      ...v1,
      trustTier: "connected",
      capabilities: [],
      operations: v1.operations.map((op) => ({ ...op })),
    };
  }
  requireJson(input, {
    bytes: protocolLimits.definitionBytes,
    label: "Definition",
  });
  const parsed = v11DefinitionShape.parse(input);
  requireCondition(
    new Set(parsed.operations.map((operation) => operation.id)).size ===
      parsed.operations.length,
    "Operation IDs must be unique.",
  );
  requireCondition(
    parsed.operations.every(
      (operation) =>
        operation.compose === undefined ||
        (operation.scope !== "objects" && operation.effect !== "read"),
    ),
    "Creation compose hints require a workspace or project write/execute operation.",
  );

  const caps = new Set(parsed.capabilities);
  requireCondition(
    caps.size === parsed.capabilities.length,
    "Capabilities must be unique.",
  );
  // Policy conflict gate: connected apps cannot hold sensitive memory or full-conversation capabilities.
  if (parsed.trustTier === "connected") {
    requireCondition(
      !caps.has("memory:read") && !caps.has("conversation:read:all"),
      "Connected applications cannot declare memory:read or conversation:read:all.",
    );
  }
  // One-way data diode: full-read air-gapped apps cannot write shared workspace/task state.
  if (
    parsed.trustTier === "air-gapped" &&
    (caps.has("memory:read") || caps.has("conversation:read:all"))
  ) {
    requireCondition(
      !caps.has("tasks:write"),
      "Full-read air-gapped applications cannot declare shared write capabilities (tasks:write).",
    );
  }
  if (parsed.ui?.sandboxCapabilities) {
    requireCondition(
      new Set(parsed.ui.sandboxCapabilities).size ===
        parsed.ui.sandboxCapabilities.length,
      "UI sandboxCapabilities must be unique.",
    );
  }
  const operationById = new Map(
    parsed.operations.map((operation) => [operation.id, operation]),
  );
  if (parsed.searchOperationId !== undefined) {
    const searchOp = operationById.get(parsed.searchOperationId);
    requireCondition(
      searchOp !== undefined && searchOp.effect === "read",
      "searchOperationId must reference a declared read operation.",
    );
  }
  if (parsed.lifecycleHooks) {
    for (const [hookName, opId] of Object.entries(parsed.lifecycleHooks)) {
      if (opId === undefined) continue;
      const hookOp = operationById.get(opId);
      requireCondition(
        hookOp !== undefined && hookOp.effect === "write",
        `lifecycleHooks.${hookName} must reference a declared write operation.`,
      );
    }
  }
  if (parsed.handlesMediaTypes) {
    const normalized = parsed.handlesMediaTypes.map((m) => m.toLowerCase());
    requireCondition(
      new Set(normalized).size === normalized.length,
      "handlesMediaTypes must be unique.",
    );
  }
  // Multi-asset total size and uniqueness check.
  if (parsed.ui?.assets) {
    const seenPaths = new Set<string>();
    let totalBytes = 0;
    for (const asset of parsed.ui.assets) {
      requireCondition(
        !seenPaths.has(asset.path),
        `Duplicate UI asset path: ${asset.path}`,
      );
      seenPaths.add(asset.path);
      totalBytes += asset.byteLength;
      requireCondition(
        totalBytes <= v1UiAssetLimits.maxTotalBytes,
        `UI multi-asset bundle exceeds ${v1UiAssetLimits.maxTotalBytes}-byte budget.`,
      );
    }
  }

  return {
    ...parsed,
    operations: parsed.operations.map((operation) => ({
      ...operation,
      inputSchema: parseOperationSchemaV1(operation.inputSchema),
      outputSchema: parseOperationSchemaV1(operation.outputSchema),
    })),
  };
}

/** Validates either a frozen v1 definition (strictly preserving v1 canonical JSON)
 * or an extended v1.1 manifest (preserving trustTier, runtimeMode, capabilities,
 * shellSlots, authority, workspace scope, and extended JSON Schemas). */
export function parseAnyCognitiveAppDefinition(
  input: unknown,
): CognitiveAppDefinition | CognitiveAppManifestV1 {
  if (
    record(input) &&
    input.format === cognitiveAppV1Format
  ) {
    return parseCognitiveAppManifestV1(input);
  }
  return parseCognitiveAppDefinition(input);
}

/** One-way data diode sanitization for UI compose() text: strips invisible/zero-width
 * and control characters (preserving \n and \t) and neutralizes fake system boundaries. */
export function sanitizeComposedText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Strip zero-width & bidi override characters (U+200B..U+200F, U+202A..U+202E, U+2060..U+206F, U+FEFF)
    if (
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff
    ) {
      continue;
    }
    // Strip C0 controls (except \t=0x09, \n=0x0A, \r=0x0D normalized later) and C1 controls (0x7F, 0x80..0x9F)
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      continue;
    }
    out += text[i]!;
  }
  return out
    .replaceAll("\r\n", "\n")
    .replace(/<\s*\/?\s*SYSTEM_MESSAGE\s*>/gi, "[system-boundary]")
    .replace(/<\|im_start\|>|<\|im_end\|>/gi, "[role-boundary]");
}
