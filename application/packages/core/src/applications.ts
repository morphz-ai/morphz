import { z } from "zod";
import { textQuoteAnchorSchema } from "./text-quotes.js";
import { routineAppId } from "./routine.js";
import { readingLocationSchema } from "./reader.js";
import {
  applicationManifestFormat,
  legacyApplicationManifestFormat,
  routinesName,
} from "./application-names.js";

// Work UI package v1 is a host extension, not a change to the HNS format.
const name = z.string().trim().min(1).max(100);
export const applicationManifestSchema = z
  .object({
    format: z.enum([
      applicationManifestFormat,
      legacyApplicationManifestFormat,
    ]),
    id: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    title: name,
    description: z.string().max(500),
    icon: z.enum([
      "layers",
      "document",
      "globe",
      "code",
      "book",
      "film",
      "terminal",
      "activity",
      "cognition",
      "routines",
      "collaborators",
      "key",
    ]),
    iconImage: z
      .string()
      .max(180000)
      .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/)
      .optional(),
    permissions: z
      .array(z.enum(["artifacts.read", "artifacts.write", "input.compose"]))
      .max(3),
    harness: z.object({ id: name, version: name }).strict().nullable(),
    ui: z.discriminatedUnion("type", [
      z
        .object({
          type: z.literal("builtin"),
          view: z.enum([
            "objects",
            "browser",
            "script-studio",
            "reader",
            "terminal",
            "writing",
            "monitor",
            "routines",
            "cognition",
            "code",
            "collaborators",
            "keychain",
          ]),
          presentation: z.enum(["workspace", "immersive"]).optional(),
        })
        .strict(),
      z
        .object({
          type: z.literal("sandbox"),
          html: z.string().min(1).max(4_000_000),
          presentation: z.enum(["workspace", "immersive"]).optional(),
        })
        .strict(),
    ]),
  })
  .strict();
export type ApplicationManifest = z.infer<typeof applicationManifestSchema>;

/** The relational installation record excludes executable UI bytes. The
 * exact HTML is read from the referenced immutable Store version on demand.
 */
export const uiPackageHeaderSchema = applicationManifestSchema
  .omit({ ui: true })
  .extend({
    ui: z
      .object({
        type: z.literal("sandbox"),
        presentation: z.enum(["workspace", "immersive"]).optional(),
      })
      .strict(),
  })
  .strict();
export type UiPackageHeader = z.infer<typeof uiPackageHeaderSchema>;

/** The launcher can contain bundled manifests and installed package headers.
 * Installed executable bytes are never part of the workspace catalog.
 */
export const applicationCatalogEntrySchema = z.union([
  applicationManifestSchema,
  uiPackageHeaderSchema,
]);
export type ApplicationCatalogEntry = z.infer<
  typeof applicationCatalogEntrySchema
>;

export function uiPackageHeader(
  manifest: ApplicationManifest,
): UiPackageHeader {
  if (manifest.ui.type !== "sandbox")
    throw new Error("只有独立界面包可以进入安装记录。");
  const { html: _html, ...ui } = manifest.ui;
  return uiPackageHeaderSchema.parse({ ...manifest, ui });
}

/** Presentation-only correction for the bundled example's old launcher copy.
 * Installed HTML, protocol, permissions, versions and saved instances stay intact.
 */
export function applicationDescription(app: ApplicationCatalogEntry) {
  return app.id === "example.scratchpad" &&
    app.description === "宿主协议示例：独立界面、状态恢复、保存对象与协作输入。"
    ? "记下想法，保存为文档，或交给 Morphz 继续整理。"
    : app.description;
}
export const applicationStateSchema = z
  .record(z.string().max(100), z.json())
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 65536,
    "应用视图状态超过 64 KiB；正文请保存为对象。",
  );
const locationId = z.string().max(200);
const scriptTargetViewSchema = z
  .object({
    productionId: locationId,
    itemId: locationId.optional(),
    revision: z.number().int().positive().optional(),
    candidateId: locationId.optional(),
    reviewId: locationId.optional(),
  })
  .strict();
const builtinViewStateSchema = z
  .object({
    artifactId: locationId.nullable().optional(),
    url: z.string().max(4096).optional(),
    view: z.enum(["library", "editor"]).optional(),
    productionId: locationId.optional(),
    itemId: locationId.optional(),
    scriptTarget: scriptTargetViewSchema.nullable().optional(),
    navigationId: locationId.optional(),
  })
  .strict();
const nonScriptBuiltinViewStateSchema = builtinViewStateSchema.omit({
  productionId: true,
  itemId: true,
  scriptTarget: true,
});
/** Reading navigation contains immutable source coordinates, never book text. */
export const readerViewStateSchema = nonScriptBuiltinViewStateSchema
  .extend({
    revision: z.number().int().positive().optional(),
    sectionId: readingLocationSchema.shape.sectionId.optional(),
    location: readingLocationSchema.optional(),
  })
  .refine(
    (state) =>
      !(state.revision || state.sectionId || state.location) ||
      !!state.artifactId,
    "阅读定位需要读物标识。",
  )
  .refine(
    (state) =>
      !state.sectionId ||
      !state.location ||
      state.sectionId === state.location.sectionId,
    "章节与阅读位置不一致。",
  );
const externalViewStateSchema = z
  .object({
    artifactId: locationId.nullable().optional(),
    view: z.string().max(100).optional(),
  })
  .strict();
const terminalViewStateSchema = z
  .object({ terminalId: locationId.nullable().optional() })
  .strict();
const monitorViewStateSchema = z
  .object({ tab: z.enum(["processes", "context", "tokens"]).optional() })
  .strict();
const codeViewStateSchema = z
  .object({
    grantId: z.string().min(1).max(128).optional(),
    selectedPath: z.string().min(1).max(1024).optional(),
    paneMode: z.enum(["diff", "file"]).nullable().optional(),
    harnessEnabled: z.boolean().optional(),
  })
  .strict();
const emptyViewStateSchema = z.object({}).strict();
const collaboratorsViewStateSchema = z
  .object({
    tab: z.enum(["collaborators", "tokens"]).optional(),
    collaboratorId: locationId.nullable().optional(),
  })
  .strict();
const keychainViewStateSchema = z
  .object({
    selectedSecret: z.string().min(1).max(128).optional(),
  })
  .strict();

/** Discovery exposes the actual navigation fields rather than an opaque
 * dictionary. Per-app validation below still rejects cross-domain state. */
export const applicationNavigationStateSchema = z.union([
  readerViewStateSchema,
  builtinViewStateSchema,
  terminalViewStateSchema,
  monitorViewStateSchema,
  codeViewStateSchema,
  emptyViewStateSchema,
  collaboratorsViewStateSchema,
  keychainViewStateSchema,
  externalViewStateSchema,
]);

/** Platform persists window navigation, never an application's own content.
 * External Apps can keep a small shell location, not drafts or documents.
 */
export function parseApplicationViewState(appId: string, value: unknown) {
  const bounded = applicationStateSchema.parse(value);
  const schema =
    appId === "morphz.terminal"
      ? terminalViewStateSchema
      : appId === "morphz.monitor"
        ? monitorViewStateSchema
        : appId === "morphz.code"
          ? codeViewStateSchema
          : appId === "morphz.cognition" || appId === routineAppId
            ? emptyViewStateSchema
          : appId === "morphz.collaborators"
            ? collaboratorsViewStateSchema
            : appId === "morphz.keychain"
              ? keychainViewStateSchema
              : appId === "morphz.script-studio"
              ? builtinViewStateSchema
              : appId === "morphz.reader"
                ? readerViewStateSchema
                : appId.startsWith("morphz.")
                  ? nonScriptBuiltinViewStateSchema
                  : externalViewStateSchema;
  return schema.parse(bounded);
}
export const applicationInstanceSchema = z
  .object({
    id: z.string(),
    workspaceId: z.string(),
    applicationId: z.string(),
    applicationVersion: z.string(),
    revision: z.number().int().positive(),
    state: applicationStateSchema,
    status: z.enum(["open", "closed"]),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type ApplicationInstance = z.infer<typeof applicationInstanceSchema>;
export const objectsApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.objects",
  version: "1.0.0",
  title: "内容",
  description: "阅读、编辑和整理当前工作空间的内容。",
  icon: "layers",
  permissions: ["artifacts.read", "artifacts.write", "input.compose"],
  harness: null,
  ui: { type: "builtin", view: "objects" },
};

export const browserApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.browser",
  version: "1.0.0",
  title: "浏览器",
  description: "直接访问网站；需要时让 Morphz 协助。",
  icon: "globe",
  permissions: ["input.compose"],
  harness: null,
  ui: { type: "builtin", view: "browser", presentation: "workspace" },
};

export const writingApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.writing",
  version: "1.0.0",
  title: "写作",
  description: "写文稿，与 Morphz 一起续写、校对和找灵感。",
  icon: "document",
  permissions: ["artifacts.read", "artifacts.write", "input.compose"],
  harness: null,
  ui: { type: "builtin", view: "writing", presentation: "workspace" },
};

export const terminalApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.terminal",
  version: "1.0.0",
  title: "Terminal",
  description: "让 Morphz 操作内置终端，查看真实命令、输出与会话状态。",
  icon: "terminal",
  permissions: ["input.compose"],
  harness: null,
  ui: { type: "builtin", view: "terminal", presentation: "workspace" },
};

export const monitorApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.monitor",
  version: "1.0.0",
  title: "活动监视器",
  description: "查看运行中的线程与目标、上下文占用和 Token 吞吐统计。",
  icon: "activity",
  permissions: [],
  harness: null,
  ui: { type: "builtin", view: "monitor", presentation: "workspace" },
};

export const codeApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.code",
  version: "1.0.0",
  title: "Code",
  description: "在当前对话中跟进编程步骤，查看工具执行、文件写入和命令结果。",
  icon: "code",
  permissions: [],
  harness: { id: "morphz.coding", version: "1.1.0" },
  ui: { type: "builtin", view: "code", presentation: "workspace" },
};

export const routineApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: routineAppId,
  version: "1.0.0",
  title: routinesName.zh,
  description: "把提醒和定期要做的事交给 Morphz。",
  icon: "routines",
  permissions: [],
  harness: null,
  ui: { type: "builtin", view: "routines", presentation: "workspace" },
};

export const cognitionApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.cognition",
  version: "1.0.0",
  title: "认知",
  description: "探索当前活跃的认知图谱、演化脉络与退役召回。",
  icon: "cognition",
  permissions: [],
  harness: null,
  ui: { type: "builtin", view: "cognition", presentation: "workspace" },
};

export const collaboratorsApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.collaborators",
  version: "1.0.0",
  title: "协作",
  description: "连接你的智能体与协作伙伴，指派事项并在专属对话中协作。",
  icon: "collaborators",
  permissions: [],
  harness: null,
  ui: { type: "builtin", view: "collaborators", presentation: "workspace" },
};

export const keychainApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.keychain",
  version: "1.0.0",
  title: "钥匙串",
  description: "统一安全管理 API 密钥、密码与令牌；需要时由智能体发起受信任输入请求。",
  icon: "key",
  permissions: [],
  harness: null,
  ui: { type: "builtin", view: "keychain", presentation: "workspace" },
};

export const readerApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.reader",
  version: "1.0.0",
  title: "阅读",
  description: "打开书籍与文档，标注原文，与 Morphz 一起读。",
  icon: "book",
  permissions: ["artifacts.read", "input.compose"],
  harness: null,
  ui: { type: "builtin", view: "reader", presentation: "workspace" },
};

export const scriptStudioApplication: ApplicationManifest = {
  format: applicationManifestFormat,
  id: "morphz.script-studio",
  version: "1.0.0",
  title: "剧本工作室",
  description: "构思剧本与人物，直接创作分集分场，指导修改并回退版本。",
  icon: "film",
  permissions: ["input.compose"],
  // New inputs snapshot this execution package; existing inputs/retries keep
  // their immutable Harness reference. The builtin UI protocol stays v1.
  harness: { id: "morphz.script-studio", version: "2.3.0" },
  ui: { type: "builtin", view: "script-studio", presentation: "workspace" },
};

/** null/absent means unverified, never an empty installed registry. */
export function harnessReadinessError(
  required: { id: string; version: string },
  loaded: { id: string; version: string }[] | null | undefined,
): string | null {
  if (!loaded)
    return "运行服务尚未提供应用执行包的就绪检查，请更新并检查运行服务；输入会保留，不会改用普通聊天。";
  if (
    !loaded.some((h) => h.id === required.id && h.version === required.version)
  )
    return `运行服务尚未加载应用执行包 ${required.id}@${required.version}。请在当前运行服务安装并加载该版本，再重试原输入。`;
  return null;
}

export const applicationMessageSchema = z.discriminatedUnion("method", [
  z
    .object({
      method: z.literal("commentText"),
      text: z.string().trim().min(1).max(30000),
      comment: z.string().max(10000).optional(),
      artifactId: z.string().min(1).optional(),
      revision: z.number().int().positive().optional(),
      anchor: textQuoteAnchorSchema.optional(),
      point: z
        .object({ x: z.number().finite(), y: z.number().finite() })
        .strict()
        .optional(),
    })
    .strict(),
  z.object({ method: z.literal("ready") }).strict(),
  z
    .object({
      method: z.literal("saveState"),
      expectedRevision: z.number().int().positive(),
      state: applicationStateSchema,
    })
    .strict(),
  z
    .object({
      method: z.literal("readArtifact"),
      artifactId: z.string(),
      revision: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({ method: z.literal("openArtifact"), artifactId: z.string() })
    .strict(),
  z
    .object({
      method: z.literal("compose"),
      text: z.string().max(30000),
      artifactId: z.string().optional(),
    })
    .strict(),
  z.object({ method: z.literal("command"), operation: z.unknown() }).strict(),
]);
