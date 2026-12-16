import { memo, useMemo } from "react";
import { z } from "zod";
import { ArrowUpRight, Blocks } from "lucide-react";
import { Button } from "./ui/index.js";

const MAX_INLINE_BLOCKS = 8;
const MAX_BLOCK_BYTES = 16 * 1024;
const INLINE_BLOCK_FENCE = /```morphz-app-block\s*\n([\s\S]*?)\n```/g;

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

/** Parse bounded, declarative `morphz-app-block` JSON fences without executing any code. */
export function parseAppInlineBlocks(text: string): AppInlineBlock[] {
  if (!text || !text.includes("```morphz-app-block")) return [];
  const blocks: AppInlineBlock[] = [];
  INLINE_BLOCK_FENCE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_BLOCK_FENCE.exec(text)) !== null) {
    if (blocks.length >= MAX_INLINE_BLOCKS) break;
    const raw = match[1]?.trim();
    if (!raw || Buffer.byteLength(raw, "utf8") > MAX_BLOCK_BYTES) continue;
    try {
      const parsed = JSON.parse(raw);
      const validated = appInlineBlockSchema.safeParse(parsed);
      if (validated.success) {
        blocks.push(validated.data);
      }
    } catch {
      // Ignore malformed inline blocks cleanly.
    }
  }
  return blocks;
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
  const blocks = useMemo(
    () => (streaming ? [] : parseAppInlineBlocks(text)),
    [streaming, text],
  );
  if (blocks.length === 0) return null;

  return (
    <div className="app-inline-blocks" aria-label="应用内嵌卡片">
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
            <span className="app-inline-block-meta">
              {block.badge ?? block.appId}
            </span>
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
                {block.action.label}
                <ArrowUpRight size={13} aria-hidden="true" />
              </Button>
            </div>
          )}
        </section>
      ))}
    </div>
  );
});
