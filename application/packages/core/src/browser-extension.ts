import { z } from "zod";
import {
  browserTaskSchema,
  browserTaskCommandSchema,
  checkedBrowserTask,
} from "./browser-task.js";
import { browserEdgeBinding } from "./execution-files.js";

const atom = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
export const extensionBinding = z
  .object({
    scope: z.string().max(4096),
    binding: browserEdgeBinding,
  })
  .strict()
  .refine(({ scope }) => {
    try {
      return z.tuple([atom, atom, atom, atom]).safeParse(JSON.parse(scope))
        .success;
    } catch {
      return false;
    }
  });
// Chromium returns opaque document IDs, including 32 hexadecimal digits.
// The driver also verifies membership in the current task tab's frame set.
const documentId = z.string().regex(/^[0-9a-fA-F-]{32,36}$/);
export const extensionTask = browserTaskSchema
  .extend({
    profile: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/)
      .optional(),
    precise: z.boolean().optional(),
    frame: documentId.optional(),
    command: z.discriminatedUnion("type", [
      ...browserTaskCommandSchema.options,
      z.object({ type: z.literal("claim"), handoff: z.uuid() }).strict(),
      z
        .object({ type: z.literal("frames"), cursor: documentId.optional() })
        .strict(),
      z
        .object({
          type: z.literal("collect"),
          url: z.string().max(4000),
          snapshotId: z.uuid(),
          ref: z.string().regex(/^e[0-9]{1,3}$/),
          name: z
            .string()
            .min(1)
            .max(180)
            .refine(
              (s) => !/[/\\:\x00-\x1f\x7f]/.test(s) && s !== "." && s !== "..",
            ),
        })
        .strict(),
    ]),
  })
  .strict()
  .superRefine((input, ctx) => {
    const { command: c, mode, site, purpose, account, precise } = input;
    const reject = () =>
      ctx.addIssue({ code: "custom", message: "浏览器操作超出任务范围。" });
    if (precise && c.type !== "key" && c.type !== "click") return reject();
    if (
      input.frame &&
      [
        "open",
        "pages",
        "claim",
        "navigate",
        "close",
        "frames",
        "file",
      ].includes(c.type)
    )
      return reject();
    if (c.type === "collect") {
      try {
        const url = new URL(c.url);
        if (
          !/^https?:$/.test(url.protocol) ||
          url.origin !== site ||
          url.username ||
          url.password ||
          mode !== "download"
        )
          return reject();
      } catch {
        return reject();
      }
    }
    try {
      // Compare the action with its approved scope again at the receiving end.
      const command =
        c.type === "claim"
          ? { type: "pages" as const }
          : c.type === "frames"
            ? { type: "snapshot" as const }
            : c.type === "collect"
              ? {
                  type: "download" as const,
                  snapshotId: c.snapshotId,
                  ref: c.ref,
                }
              : c;
      checkedBrowserTask(
        { ...input, command },
        {
          site,
          purpose,
          mode,
          account: account ?? null,
          ...("snapshotId" in c
            ? { snapshotId: c.snapshotId, ref: c.ref }
            : {}),
          ...("file" in c ? { file: c.file } : {}),
        },
      );
    } catch {
      reject();
    }
  });
export const extensionOwner = z
  .object({
    principal: atom,
    agent: atom,
    context: atom,
    session: atom,
    thread: atom,
    target: atom,
  })
  .strict();
export const extensionWork = z
  .object({
    job: atom,
    owner: extensionOwner,
    task: extensionTask,
  })
  .strict();
export const OFFICIAL_BROWSER_EXTENSION_IDS = [
  "pbnclfhggfiijhlpkcjpkkachoaenabd",
  "olaolggancmjpfgpelmpjmiampikifhj",
] as const;

export function isOfficialBrowserExtensionId(
  id: string | null | undefined,
): id is string {
  return (
    typeof id === "string" &&
    (OFFICIAL_BROWSER_EXTENSION_IDS as readonly string[]).includes(id)
  );
}

export type ExtensionWork = z.infer<typeof extensionWork>;
export type ExtensionBinding = z.infer<typeof extensionBinding>;
