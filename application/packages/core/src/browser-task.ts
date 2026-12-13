import { z } from "zod";
import { browserActionSchema } from "./browser.js";

// Only the Runtime constructs this field on the private invocation envelope.
// The catalog contains browserTaskSchema, never browserAccessSchema.
const text = (n: number) =>
  z
    .string()
    .min(1)
    .max(n)
    .regex(/^[^\u0000-\u001f\u007f]+$/);
const modes = z.enum([
  "browse",
  "interact",
  "download",
  "upload",
  "submit",
  "publish",
]);
const access = { site: text(512), mode: modes, purpose: text(512) };
const taskAccessSchema = z
  .object({
    ...access,
    account: text(160).nullable(),
    file: z.uuid().optional(),
    snapshotId: z.uuid().optional(),
    ref: text(64).optional(),
  })
  .strict();
export const browserAccessSchema = z.union([
  taskAccessSchema,
  z.object({ mode: z.literal("current-page"), pageId: z.uuid(), epoch: z.uuid() }).strict(),
]);
const ref = { snapshotId: z.uuid(), ref: z.string().regex(/^e[0-9]{1,3}$/) };
const url = z.string().min(1).max(4000);
export const browserTaskCommandSchema = z.discriminatedUnion("type", [
  ...browserActionSchema.options,
  z.object({ type: z.literal("open"), url }).strict(),
  z.object({ type: z.literal("navigate"), url }).strict(),
  z
    .object({
      type: z.literal("pages"),
      cursor: z.uuid().optional(),
      limit: z.number().int().min(1).max(16).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("wait"),
      role: text(64).optional(),
      name: text(300),
      timeoutMs: z.number().int().min(50).max(8000).optional(),
    })
    .strict(),
  z.object({ type: z.literal("scroll"), ...ref }).strict(),
  z
    .object({
      type: z.literal("key"),
      ...ref,
      key: z.enum([
        "Enter",
        "Tab",
        "Escape",
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "Space",
      ]),
    })
    .strict(),
  z.object({ type: z.literal("drag"), ...ref, toRef: ref.ref }).strict(),
  z.object({ type: z.literal("download"), ...ref }).strict(),
  z.object({ type: z.literal("file"), file: z.uuid() }).strict(),
  z.object({ type: z.literal("upload"), ...ref, file: z.uuid() }).strict(),
  z.object({ type: z.literal("close") }).strict(),
]);
export const browserTaskSchema = z
  .object({
    ...access,
    account: text(160).optional(),
    approvalScope: z
      .enum(["once", "thread", "objective", "session"])
      .optional(),
    pageId: z.uuid().optional(),
    epoch: z.uuid().optional(),
    command: browserTaskCommandSchema,
  })
  .strict();
export type BrowserTask = z.infer<typeof browserTaskSchema>;
export type BrowserAccess = z.infer<typeof browserAccessSchema>;
export type TaskOwner = {
  principalId: string;
  agentId: string;
  projectId: string;
  sessionId: string;
  contextId: string;
  threadId: string;
  targetId: string;
};
export type BrowserTaskDriver = {
  perform: (
    owner: TaskOwner,
    task: BrowserTask,
    requestId: string,
  ) => Promise<Record<string, unknown>>;
  shutdown: () => void;
};
export function checkedBrowserTask(input: BrowserTask, access?: BrowserAccess) {
  const { site, mode, purpose, account, pageId, epoch, command } = input;
  if (
    !access ||
    access.mode === "current-page" ||
    access.site !== site ||
    access.mode !== mode ||
    access.purpose !== purpose ||
    access.account !== (account ?? null)
  )
    throw new Error("浏览器操作缺少本次 Runtime 授权。");
  const origin = new URL(site);
  if (!["https:", "http:"].includes(origin.protocol) || origin.origin !== site)
    throw new Error("网站授权需要完整且唯一的来源。");
  if ("url" in command) {
    const url = new URL(command.url);
    if (
      url.origin !== site ||
      url.username ||
      url.password ||
      url.protocol !== origin.protocol
    )
      throw new Error("目标网址超出本次站点授权。");
  }
  if (command.type === "open" || command.type === "pages") {
    if (pageId || epoch) throw new Error("此操作不指定已有任务页。");
  } else if (!pageId || !epoch) throw new Error("请提供任务页和当前页面版本。");
  const read = [
    "open",
    "pages",
    "snapshot",
    "wait",
    "navigate",
    "scroll",
    "close",
  ];
  const { type } = command;
  if (mode === "upload" && type === "upload" && command.file === access.file)
    return;
  if (mode === "download" && (type === "download" || type === "file")) return;
  if (
    (mode === "submit" || mode === "publish") &&
    (type === "click" || type === "key") &&
    command.snapshotId === access.snapshotId &&
    command.ref === access.ref
  )
    return;
  if ((mode === "browse" || mode === "interact") && read.includes(type)) return;
  if (mode === "interact" && ["fill", "click", "drag", "key"].includes(type))
    return;
  throw new Error("浏览器动作超出本次授权范围。");
}
