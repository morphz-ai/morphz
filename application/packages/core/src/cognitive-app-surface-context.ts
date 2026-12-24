import { z } from "zod";
import {
  isPortableText,
  parseOperationResources,
  parseWireJson,
  type OperationResourceReference,
} from "../../cognitive-app-sdk/src/protocol.js";
import {
  cognitiveSurfaceContextBytes,
  parseBoundedOpaqueLocator,
} from "../../cognitive-app-sdk/src/browser-wire.js";
import { canonicalJsonBytes } from "../../cognitive-app-sdk/src/domain-wire.js";
import type { CognitiveAppApplicationTarget } from "./cognitive-app-application-target.js";

/** Host-stamped ambient context describing what a cognitive app view is
 * currently displaying. Never grants permission or carries document body text. */
export type CognitiveSurfaceContext = Readonly<{
  appId: string;
  viewId: string;
  label: string;
  summary?: string;
  object?: OperationResourceReference;
  locator?: Readonly<Record<string, unknown>>;
}>;

const appIdPattern = /^[a-z0-9][a-z0-9.-]{1,100}$/;
const viewIdPattern = /^[A-Za-z0-9_-]{1,100}$/;
const shape = z
  .object({
    appId: z.string().regex(appIdPattern),
    viewId: z.string().regex(viewIdPattern),
    label: z.string().trim().min(1).max(180).refine(isPortableText),
    summary: z.string().trim().min(1).max(300).refine(isPortableText).optional(),
    object: z.unknown().optional(),
    locator: z.unknown().optional(),
  })
  .strict();

export function parseCognitiveSurfaceContext(
  input: unknown,
): CognitiveSurfaceContext {
  // Reject accessors/non-JSON before reading any field; detach from callers.
  const raw = shape.parse(JSON.parse(JSON.stringify(parseWireJson(input))));
  const object =
    raw.object !== undefined
      ? Object.freeze(parseOperationResources("objects", [raw.object])[0]!)
      : undefined;
  const locator =
    raw.locator !== undefined
      ? (Object.freeze(parseBoundedOpaqueLocator(raw.locator)) as Readonly<
          Record<string, unknown>
        >)
      : undefined;
  const body = {
    label: raw.label,
    ...(raw.summary !== undefined ? { summary: raw.summary } : {}),
    ...(object !== undefined ? { object } : {}),
    ...(locator !== undefined ? { locator } : {}),
  };
  const bodyBytes = new TextEncoder().encode(JSON.stringify(body)).byteLength;
  if (bodyBytes > cognitiveSurfaceContextBytes) {
    throw new Error(
      `认知应用视图上下文超过 ${cognitiveSurfaceContextBytes} 字节上限。`,
    );
  }
  return Object.freeze({
    appId: raw.appId,
    viewId: raw.viewId,
    ...body,
  });
}

export const cognitiveSurfaceContextSchema = z
  .unknown()
  .transform((value, ctx) => {
    try {
      return parseCognitiveSurfaceContext(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "认知应用视图上下文无效。" });
      return z.NEVER;
    }
  });

export function sameCognitiveSurfaceContext(
  left: CognitiveSurfaceContext | undefined,
  right: CognitiveSurfaceContext | undefined,
): boolean {
  if (!left || !right) return left === right;
  const a = canonicalJsonBytes(left);
  const b = canonicalJsonBytes(right);
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Inspect only own enumerable data descriptors without invoking accessors. */
export function guardCognitiveSurfaceCommand(input: unknown): void {
  if (!input || typeof input !== "object") return;
  const op = Object.getOwnPropertyDescriptor(input, "operation");
  if (!op) {
    if ("operation" in input) throw new Error("输入操作必须是自有数据。");
    return;
  }
  if (!("value" in op)) throw new Error("输入操作不是有效的自有数据。");
  const carrier: unknown = op.value;
  if (!carrier || typeof carrier !== "object") return;
  const slot = Object.getOwnPropertyDescriptor(carrier, "cognitiveSurface");
  if (!slot) {
    if ("cognitiveSurface" in carrier)
      throw new Error("视图上下文必须是自有数据。");
    return;
  }
  if (!("value" in slot) || !slot.enumerable)
    throw new Error("视图上下文不是有效的自有数据。");
  if (slot.value !== undefined) parseCognitiveSurfaceContext(slot.value);
}

/** Ambient surface context requires a matching cognitiveApplication target and
 * must not be mixed with builtin document/reading/script/localFile slots. */
export function coherentCognitiveSurfaceInput(input: {
  cognitiveSurface?: CognitiveSurfaceContext;
  cognitiveApplication?: CognitiveAppApplicationTarget;
  artifactId?: string | null;
  artifactRevision?: number | null;
  reading?: unknown;
  scriptGeneration?: unknown;
  scriptTarget?: unknown;
  localFile?: unknown;
}): boolean {
  const surface = input.cognitiveSurface;
  return (
    !surface ||
    (!!input.cognitiveApplication &&
      surface.appId === input.cognitiveApplication.authority.appId &&
      !input.artifactId &&
      !input.artifactRevision &&
      !input.reading &&
      !input.scriptGeneration &&
      !input.scriptTarget &&
      !input.localFile)
  );
}
