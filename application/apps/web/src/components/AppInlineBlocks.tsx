import { memo, useMemo } from "react";
import { z } from "zod";
import { ArrowUpRight, Blocks } from "lucide-react";
import { Badge, Button } from "./ui/index.js";
import { t, useLocale } from "../i18n/index.js";

const MAX_INLINE_BLOCKS = 8;
const MAX_BLOCK_BYTES = 16 * 1024;
const INLINE_BLOCK_FENCE = /```morphz-app-block\s*\n([\s\S]*?)\n```/g;
const UTF8_ENCODER = new TextEncoder();

const appInlineBlockFieldSchema = z
  .object({
    label: z.string().min(1).max(80),
    value: z.string().max(400),
  })
  .strict();

export const appInlineBlockSchema = z
  .object({
    kind: z.enum(["card", "metric", "diff", "status"]),
    appId: z.string().min(1).max(120),
    title: z.string().min(1).max(200),
    summary: z.string().max(1000).optional(),
    badge: z.string().max(60).optional(),
    fields: z.array(appInlineBlockFieldSchema).max(12).optional(),
    action: z
      .object({
        label: z.string().min(1).max(80),
        objectId: z.string().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type AppInlineBlock = z.infer<typeof appInlineBlockSchema>;

function parseSingleBlock(rawBody: string | undefined): AppInlineBlock | null {
  const trimmed = rawBody?.trim();
  if (!trimmed || UTF8_ENCODER.encode(trimmed).byteLength > MAX_BLOCK_BYTES) {
    return null;
  }
  try {
    const validated = appInlineBlockSchema.safeParse(JSON.parse(trimmed));
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

/** Parse bounded, declarative `morphz-app-block` JSON fences without executing any code. */
export function parseAppInlineBlocks(text: string): AppInlineBlock[] {
  if (!text || !text.includes("```morphz-app-block")) return [];
  const blocks: AppInlineBlock[] = [];
  INLINE_BLOCK_FENCE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_BLOCK_FENCE.exec(text)) !== null) {
    if (blocks.length >= MAX_INLINE_BLOCKS) break;
    const block = parseSingleBlock(match[1]);
    if (block) blocks.push(block);
  }
  return blocks;
}

/** Remove validated `morphz-app-block` fences from Markdown so cards do not duplicate raw JSON. */
export function stripAppInlineBlocks(text: string): string {
  if (!text || !text.includes("```morphz-app-block")) return text;
  let count = 0;
  const stripped = text.replace(INLINE_BLOCK_FENCE, (full, body: string) => {
    if (count >= MAX_INLINE_BLOCKS) return full;
    if (!parseSingleBlock(body)) return full;
    count += 1;
    return "";
  });
  return stripped.replace(/\n{3,}/g, "\n\n").trim();
}

export const AppInlineBlocks = memo(function AppInlineBlocks({
  text,
  streaming = false,
  onOpenObject,
}: {
  text: string;
  streaming?: boolean;
  onOpenObject?: (id: string) => void;
}) {
  useLocale();
  const blocks = useMemo(
    () => (streaming ? [] : parseAppInlineBlocks(text)),
    [streaming, text],
  );
  if (blocks.length === 0) return null;

  return (
    <div className="app-inline-blocks" aria-label={t("common_a.appInlineBlocks.label")}>
      {blocks.map((block, index) => (
        <section
          key={`${block.appId}-${index}`}
          className="app-inline-block-card"
          data-kind={block.kind}
        >
          <header className="app-inline-block-head">
            <span className="app-inline-block-title">
              <Blocks size={14} aria-hidden="true" />
              <strong>{block.title}</strong>
            </span>
            {block.badge && <Badge variant="default">{block.badge}</Badge>}
          </header>
          {block.summary && (
            <p className="app-inline-block-summary">{block.summary}</p>
          )}
          {block.fields && block.fields.length > 0 && (
            <dl className="app-inline-block-fields">
              {block.fields.map((field, fIdx) => (
                <div key={fIdx} className="app-inline-block-field">
                  <dt>{field.label}</dt>
                  <dd>{field.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {block.action?.objectId && onOpenObject && (
            <div className="app-inline-block-actions">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onOpenObject(block.action!.objectId!)}
              >
                <span>{block.action.label}</span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </Button>
            </div>
          )}
        </section>
      ))}
    </div>
  );
});
