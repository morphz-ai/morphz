import { routineRequestSchema } from "../../core/src/routine.js";
import { z } from "zod";
import { refineDocumentRevision } from "../../core/src/document-edits.js";
import { DomainError } from "../../core/src/model.js";
import {
  scriptStudioApplication,
  applicationNavigationStateSchema,
} from "../../core/src/applications.js";
import { scriptCommandSchema } from "../../core/src/script-studio.js";
import { scriptToolSchema } from "../../core/src/script-tool.js";
import { bookmarkRequestSchema } from "../../core/src/bookmarks.js";
import { collaboratorToolSchema } from "../../core/src/collaborators.js";
import { readerToolSchema, readerImportSchema } from "../../core/src/reader.js";
import { channelAttachReplyRequestSchema } from "../../core/src/channels.js";
import { applicationToolSchema } from "../../core/src/application-tool.js";
import { profileToolSchema } from "../../core/src/profile.js";
import { cognitiveAppToolSchema } from "../../core/src/cognitive-app-tool.js";
import {
  WORK_RELATION_REASON_MAX,
  workRelationKindSchema,
} from "../../core/src/work-relations.js";

const contentIdField = z.string().min(1).max(200);
export const contentArchiveOpSchema = z
  .object({
    contentId: contentIdField,
    revision: z.number().int().positive(),
  })
  .strict();
export const contentPinOpSchema = z
  .object({
    contentId: contentIdField,
    revision: z.number().int().positive(),
    pinned: z.boolean(),
  })
  .strict();
export const contentStarOpSchema = z
  .object({
    contentId: contentIdField,
    revision: z.number().int().positive(),
    starred: z.boolean(),
  })
  .strict();
export const contentTagsListOpSchema = z
  .object({
    projectId: contentIdField.optional(),
    archived: z.enum(["exclude", "only", "all"]).optional(),
    query: z.string().max(64).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    after: z
      .object({ tagKey: z.string().min(1).max(64) })
      .strict()
      .optional(),
  })
  .strict();
export const contentTagsUpdateOpSchema = z
  .object({
    contentId: contentIdField,
    revision: z.number().int().positive(),
    tags: z.array(z.string().min(1).max(64)).max(20),
  })
  .strict();
export const contentStorageCandidatesOpSchema = z
  .object({
    projectId: contentIdField.optional(),
    minBytes: z.number().int().min(0).optional(),
    olderThanIso: z.iso.datetime().optional(),
    maxExcerptChars: z.number().int().min(0).max(240).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    before: z
      .object({
        key: z.string().min(1).max(180),
        contentId: contentIdField,
      })
      .strict()
      .optional(),
  })
  .strict();
export const contentUnlinkOpSchema = z
  .object({
    relationId: contentIdField,
  })
  .strict();
export const contentUpdateRelationOpSchema = z
  .object({
    relationId: contentIdField,
    relation: workRelationKindSchema.optional(),
    reason: z.string().max(WORK_RELATION_REASON_MAX).nullable().optional(),
  })
  .strict()
  .refine(
    (input) => input.relation !== undefined || input.reason !== undefined,
    "请提供要修改的关联类型或原因。",
  );
export const contentGraphOpSchema = z
  .object({
    projectId: contentIdField.optional(),
    kinds: z.array(workRelationKindSchema).max(7).optional(),
    includeIsolated: z.boolean().optional(),
    includeArchived: z.boolean().optional(),
    focusContentId: contentIdField.optional(),
    limit: z.number().int().min(1).max(300).optional(),
  })
  .strict();

export const operationRequestSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("list"),
      domain: z.string().max(100).optional(),
      query: z.string().max(200).default(""),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(50).default(20),
    })
    .strict(),
  z
    .object({ action: z.literal("describe"), operationId: z.string().max(100) })
    .strict(),
  z
    .object({
      action: z.literal("invoke"),
      operationId: z.string().max(100),
      parameters: z.unknown(),
    })
    .strict(),
  // Inspect a direct input shape only. This variant cannot carry a call.
  z
    .object({
      action: z.literal("schema"),
      field: z.enum([
        "script",
        "browser",
        "management",
        "bookmarks",
        "rowOperations",
        "cursor",
      ]),
      variant: z.string().min(1).max(100).optional(),
    })
    .strict(),
]);

type Effect = "read" | "write" | "execute";
type Definition = {
  id: string;
  domain: string;
  title: string;
  effect: Effect;
  parameters: z.ZodObject;
  request: (parameters: Record<string, unknown>) => Record<string, unknown>;
};

/** Discovery is an adapter over the existing, authorized domain commands, not
 * another dispatcher, workflow engine, or authority supplied by the model.
 * Parameter constraints are the same Zod instances used by those commands.
 */
export function applicationOperations(shape: Record<string, z.ZodType>) {
  const definitions: Definition[] = [];
  const add = (
    id: string,
    title: string,
    effect: Effect,
    parameters: z.ZodObject,
    request: Definition["request"],
  ) =>
    definitions.push({
      id,
      domain: id.split(".")[0]!,
      title,
      effect,
      parameters,
      request,
    });
  const fields = (required: string, optional = "", source = shape) => {
    const result: Record<string, z.ZodType> = {};
    for (const key of optional.split(" ").filter(Boolean))
      result[key] = source[key]!;
    for (const key of required.split(" ").filter(Boolean)) {
      const field = source[key]!;
      result[key] = field.nonoptional();
    }
    return z.object(result).strict();
  };
  const simple = (
    id: string,
    title: string,
    effect: Effect,
    action: string,
    required = "",
    optional = "",
  ) =>
    add(id, title, effect, fields(required, optional), (params) => ({
      action,
      ...params,
    }));
  const withoutAction = (schema: z.ZodObject) => schema.omit({ action: true });
  add(
    "conversations.search",
    "查找本次原始输入所属对话的已保存消息与回复",
    "read",
    (shape.conversationSearch as z.ZodOptional<z.ZodObject>).unwrap(),
    (params) => ({ action: "conversation-search", conversationSearch: params }),
  );
  for (const schema of profileToolSchema.options) {
    const action = schema.shape.action.value;
    add(
      `profile.${action}`,
      action === "read"
        ? "读取本人和智能体资料"
        : action === "update"
          ? "实际保存自身个人智能体资料；省略保留、null取消；enabled独立控制使用，关闭保留设定；须使用当前revision和稳定commandId，不能改用户或团队智能体"
          : "请求用户确认资料修改（不会直接保存）",
      action === "read" ? "read" : "write",
      withoutAction(schema),
      (params) => ({ action: "profile", profile: { action, ...params } }),
    );
  }
  for (const schema of applicationToolSchema.options) {
    const action = schema.shape.action.value;
    add(
      `applications.${action}`,
      action === "list"
        ? "查找已安装应用和当前项目窗口"
        : "打开或导航已安装应用窗口；阅读跳转用 state 的读物、版本与章节／位置，不是保存阅读偏好",
      action === "list" ? "read" : "write",
      action === "launch"
        ? withoutAction(
            schema.extend({
              state: applicationNavigationStateSchema.default({}),
            }),
          )
        : withoutAction(schema),
      (params) => ({
        action: "applications",
        applications: { action, ...params },
      }),
    );
  }
  const cognitiveLabels = {
    list: "查找本人获权认知应用和连接，不加载全部业务 Schema",
    describe: "读取精确应用版本的操作目录；传入 operationId 时再展开该操作的入参 Schema",
    invoke: "调用精确领域操作；新命令由 Host 派生，read 不创建命令",
    status: "核已有命令的持久事实，不重新执行",
    recover: "核已有命令的真实回执，不重新发送业务调用",
  };
  for (const schema of cognitiveAppToolSchema.options) {
    const action = schema.shape.action.value;
    add(
      `cognitive.${action}`,
      cognitiveLabels[action],
      action === "invoke" || action === "recover" ? "execute" : "read",
      withoutAction(schema),
      (params) => ({ action: "cognitive", cognitive: { action, ...params } }),
    );
  }
  add(
    "reader.import",
    "导入书籍：workspace 使用当前执行已授权的默认工作目录中的相对路径，无需额外目录授权；attachment 使用本次附件，directory 使用本次目录授权。返回内容ID和版本，不自动打开",
    "write",
    readerImportSchema,
    (params) => ({ action: "reader-import", readerImport: params }),
  );
  add(
    "channels.attach-reply",
    "为当前微信回复显式附带一个获准文件（workspace/directory/document/reader/attachment/generated；generated 可内联 utf8/base64 内容且必须提供带扩展名的 filename）；不解析回复文本中的路径自动外发。仅前台微信对话可用，单条最多 8 个、单文件 ≤20MB（图片 ≤6MB、文本 ≤8MB、内联 generated ≤700KB），总计 ≤40MB；排队后随本轮最终回复一并发送",
    "write",
    channelAttachReplyRequestSchema,
    (params) => ({ action: "channel-attach-reply", channelAttachReply: params }),
  );
  const readingLabels: Record<string, string> = {
    catalog: "查找获准读物",
    marks: "读取用户的私人书签、高亮和批注",
    "mark-add": "保存书签、高亮或批注",
    "mark-update": "修改已有标注",
    "mark-remove": "移除标注（可恢复）",
    "mark-restore": "恢复已移除标注",
    "save-position":
      "仅持久保存阅读进度与偏好，不跳转当前窗口；打开书籍或跳转章节／页面请用 applications.launch",
    ocr: "本机逐页 OCR、状态、取消与校对（模型安装须用户确认）",
  };
  for (const schema of readerToolSchema.options) {
    const action = schema.shape.action.value;
    add(
      `reader.${action}`,
      readingLabels[action]!,
      ["catalog", "marks"].includes(action) ? "read" : "write",
      withoutAction(schema),
      (params) => ({ action: "reader", reader: { action, ...params } }),
    );
  }

  simple(
    "input.read",
    "读取本次真实输入及附件、选择线索",
    "read",
    "read-input",
  );
  simple(
    "connection.status",
    "检查连接和模型配置，不修改凭据",
    "read",
    "connection-status",
  );
  simple(
    "content.list",
    "列出内容与确切版本（前台可按 archived、tag、tags 筛选资料）",
    "read",
    "list",
    "",
    "archived contentOnly sort offset cursor limit projectId tag tags",
  );
  simple(
    "content.search",
    "查找内容标题与获准的正文及读物（前台可按 archived 筛选已归档资料）",
    "read",
    "search",
    "query",
    "offset limit includeTitles kind kinds appIds archived sort projectId",
  );
  simple(
    "content.create-document",
    "保存文档、报告或 Markdown 表格。个人对话默认存入未归项目，指定 projectId 时仅写入获授权的项目",
    "write",
    "create-document",
    "title markdown",
    "projectId",
  );
  add(
    "content.revise-document",
    "精确局部修订文档（优先 edits），保留版本；全文重写才用 markdown 与 title",
    "write",
    fields("artifactId revision", "title markdown edits projectId").superRefine(
      refineDocumentRevision,
    ),
    (params) => ({ action: "revise-document", ...params }),
  );
  simple(
    "content.organize",
    "重命名资料、归入已有项目或新建项目并归入（content.id 统一支持目录返回的 contentId；剧本亦兼容传 appObjectId）",
    "write",
    "organize-content",
    "content revision metadata",
  );
  add(
    "content.archive",
    "将一条资料归档（可从已归档恢复，前台对话可用）",
    "write",
    contentArchiveOpSchema,
    (params) => ({ action: "content-archive", ...params }),
  );
  add(
    "content.unarchive",
    "将已归档资料恢复为活跃资料（前台对话可用）",
    "write",
    contentArchiveOpSchema,
    (params) => ({ action: "content-unarchive", ...params }),
  );
  add(
    "content.pin",
    "置顶或取消置顶资料（前台对话可用）",
    "write",
    contentPinOpSchema,
    (params) => ({ action: "content-pin", ...params }),
  );
  add(
    "content.star",
    "收藏或取消收藏资料（前台对话可用）",
    "write",
    contentStarOpSchema,
    (params) => ({ action: "content-star", ...params }),
  );
  add(
    "content.tags.list",
    "查询当前可访问资料的已有标签及数量（支持分页与前缀筛选）",
    "read",
    contentTagsListOpSchema,
    (params) => ({ action: "content-tags-list", ...params }),
  );
  add(
    "content.tags.update",
    "设置资料标签（前台对话可用；不改变项目归属、权限、正文或实质修改时间）",
    "write",
    contentTagsUpdateOpSchema,
    (params) => ({ action: "content-tags-update", ...params }),
  );
  add(
    "content.storage-candidates",
    "盘点已归档的大体积/长期未用可清理资料清单（仅只读盘点，不可直接删除）",
    "read",
    contentStorageCandidatesOpSchema,
    (params) => ({ action: "content-storage-candidates", ...params }),
  );
  simple(
    "content.link",
    "关联两个对象（支持跨项目；建议附带 reason 说明原因，同类型无原因旧边会自动补全，同对最多 8 条）",
    "write",
    "link",
    "artifactId toId relation",
    "reason",
  );
  add(
    "content.update-relation",
    "补充或修改已有关联的类型与原因（仅前台对话可用）",
    "write",
    contentUpdateRelationOpSchema,
    (params) => ({ action: "content-update-relation", ...params }),
  );
  add(
    "content.unlink",
    "移除一条对象关联（仅前台对话可用）",
    "write",
    contentUnlinkOpSchema,
    (params) => ({ action: "content-unlink", ...params }),
  );
  simple(
    "content.relations",
    "读取对象的关联与原因说明",
    "read",
    "relations",
    "artifactId",
    "relationCursor limit",
  );
  add(
    "content.graph",
    "读取授权资料的关联图谱节点、连线与原因（有界索引投影，不含正文）",
    "read",
    contentGraphOpSchema,
    (params) => ({ action: "content-graph", ...params }),
  );
  simple(
    "content.annotate",
    "对确切版本添加批注",
    "write",
    "annotate",
    "artifactId revision quote body",
    "page projectId",
  );
  simple(
    "table.create",
    "创建持续维护的交互数据表",
    "write",
    "create-interactive",
    "title interactive",
    "projectId",
  );
  simple(
    "table.revise",
    "修改数据表，保留行列 ID",
    "write",
    "revise-interactive",
    "artifactId revision title interactive",
    "projectId",
  );
  simple(
    "table.patch",
    "按当前版本增改、删除或恢复表格记录",
    "write",
    "patch-interactive",
    "artifactId revision rowOperations",
    "projectId",
  );
  simple(
    "tasks.list",
    "读取事项、可见顺序及顺序版本",
    "read",
    "list-tasks",
    "",
    "offset limit",
  );
  simple(
    "tasks.create",
    "创建事项，不默认启动执行",
    "write",
    "create-task",
    "title task",
  );
  simple(
    "tasks.revise",
    "修改事项",
    "write",
    "revise-task",
    "artifactId revision title task",
  );
  simple(
    "tasks.reorder",
    "调整事项优先顺序",
    "write",
    "reorder-tasks",
    "taskIds orderRevision",
  );
  simple(
    "tasks.arrange",
    "设置负责人、截止日期及项目",
    "write",
    "arrange-task",
    "artifactId revision changes",
  );
  simple(
    "tasks.start",
    "请求执行事项",
    "execute",
    "start-task",
    "artifactId revision",
  );
  simple(
    "tasks.cancel",
    "取消未启动事项",
    "write",
    "cancel-task",
    "artifactId revision",
  );
  simple(
    "tasks.status",
    "检查实际执行、依赖和成果",
    "read",
    "task-status",
    "artifactId",
  );
  simple(
    "tasks.control",
    "暂停、恢复或停止实际执行",
    "execute",
    "control-task",
    "artifactId control",
  );
  simple(
    "tasks.finish",
    "用已保存成果交付自己负责的事项",
    "write",
    "finish-task",
    "artifactId revision resultIds",
  );
  const workTasks = (
    shape.workTask as z.ZodOptional<z.ZodDiscriminatedUnion>
  ).unwrap();
  for (const schema of workTasks.options) {
    const taskSchema = schema as z.ZodObject;
    const action = (taskSchema.shape.action as z.ZodLiteral<string>).value;
    const labels: Record<string, string> = {
      list: "读取事项列表（主对话默认跨项目）",
      create: "创建事项，不自动执行",
      version: "读取事项的确切版本",
      responses: "读取事项协作流记录",
      revise: "按版本修订事项",
      cancel: "按版本取消事项（进行中的智能体事项需先停止）",
      restore: "按版本恢复已取消的事项",
      comment: "在事项协作流中留言",
      deliver: "提交事项交付结果等待人类验收",
      complete: "按用户明确指令完成/重开本人事项或确认通过智能体事项（后台任务禁用）",
      review: "按用户明确指令验收通过或退回修改智能体事项（后台任务禁用）",
      order: "读取事项排序版本",
      reorder: "按版本调整事项优先级顺序",
      "reorder-batch": "按版本批量重排多个事项顺序",
      start: "请求执行已指派给 Agent 的事项",
      runs: "读取事项已提交的执行关联",
      "run-status": "向 Runtime 核对一次执行的当前状态",
      stop: "停止一次确切的事项执行",
      pause: "暂停一次定时事项的后续触发",
      resume: "恢复一次定时事项的后续触发",
    };
    add(
      `work-tasks.${action}`,
      labels[action]!,
      ["start", "stop", "pause", "resume"].includes(action)
        ? "execute"
        : ["list", "version", "responses", "order", "runs", "run-status"].includes(
              action,
            )
          ? "read"
          : "write",
      withoutAction(taskSchema),
      (params) => ({ action: "work-task", workTask: { action, ...params } }),
    );
  }
  simple(
    "browser.control",
    "在授权范围内打开任务页、查找控件与操作网页，也可协助当前页",
    "execute",
    "browser",
    "browser",
  );
  for (const schema of collaboratorToolSchema.options) {
    const colSchema = schema as z.ZodObject;
    const action = (colSchema.shape.action as z.ZodLiteral<string>).value;
    const labels: Record<string, string> = {
      list: "列出已接入的协作者及其主动调用可用状态",
      invoke: "主动调用支持命令行协议的外部协作者执行任务或提问",
      wait: "继续等待正在运行中的外部协作者调用完成",
      cancel: "取消正在运行中的外部协作者调用",
      invocations: "分页查看外部协作者主动调用记录",
    };
    add(
      `collaborators.${action}`,
      labels[action]!,
      action === "list" || action === "invocations" ? "read" : "execute",
      withoutAction(colSchema),
      (params) => ({ action: "collaborators", collaborators: { action, ...params } }),
    );
  }

  const management = (shape.management as z.ZodOptional<z.ZodObject>).unwrap()
    .shape;
  for (const domain of ["projects", "conversations"] as const) {
    const target = domain === "projects" ? "projectId" : "conversationId";
    for (const [action, label] of Object.entries({
      list: "查找",
      overview: "查看概览",
      create: "创建",
      rename: "重命名",
      update: "更新设定",
      archive: "归档",
      restore: "恢复",
      delete: "移入回收站",
    })) {
      if (
        domain === "conversations" &&
        ["create", "update", "overview", "delete"].includes(action)
      )
        continue;
      add(
        `${domain}.${action}`,
        `${label}${domain === "projects" ? "项目" : "会话"}`,
        action === "list" || action === "overview" ? "read" : "write",
        action === "list"
          ? fields("", "status query offset cursor limit projectId", management)
          : action === "overview"
            ? fields("projectId", "", management)
            : action === "create"
              ? fields("title", "description instructions contextMode", management)
              : action === "update"
                ? fields(`${target} revision`, "description instructions", management)
                : fields(
                    `${target} revision${action === "rename" ? " title" : ""}`,
                    "",
                    management,
                  ),
        (params) => ({ action: domain, management: { action, ...params } }),
      );
    }
  }
  for(const schema of routineRequestSchema.options){
    const action=schema.shape.action.value;
    const title = {
      create: "按用户要求添加日常提醒或定期工作，首次时间带时区",
      list: "查看我的日常",
      feed: "查看最近运行动态",
      get: "查看日常安排和当前版本",
      history: "分页查看日常运行记录",
      update: "修改日常安排及首次运行时间",
      run: "单独运行一次，不改变原计划",
      pause: "暂停后续运行",
      resume: "恢复运行",
      cancel: "取消后续安排，保留历史",
      retry: "按原命令核对待确认操作",
    }[action];
    add("routines."+action,title,["get","history","list","feed"].includes(action)?"read":"execute",
      withoutAction(schema),(params)=>({action:"routines",routines:{action,...params}}));
  }
  for (const schema of bookmarkRequestSchema.options) {
    const action = schema.shape.action.value;
    add(
      `bookmarks.${action}`,
      {
        list: "查找浏览器收藏",
        add: "收藏网址",
        update: "修改收藏",
        remove: "移除收藏",
        restore: "恢复收藏",
      }[action],
      action === "list" ? "read" : "write",
      withoutAction(schema),
      (params) => ({ action: "bookmarks", bookmarks: { action, ...params } }),
    );
  }
  for (const schema of scriptToolSchema.options) {
    const action = schema.shape.action.value;
    if (action === "command") {
      for (const command of scriptCommandSchema.options) {
        const name = command.shape.action.value;
        const labels: Record<string, string> = {
          "create-production": "创建剧本",
          "create-item":
            "创建创作条目并保存正文；分场须 parentId 与 dependencies 绑定所属集当前版本，可含地点、时间及确切角色引用",
          "revise-item": "修改当前正文并保存新版本",
          "restore-item": "把确切历史版本恢复为新的当前正文",
          "submit-candidate": "提交已固定范围的候选",
          "add-review": "提交已固定版本的审阅意见",
        };
        if (labels[name])
          add(
            `script.${name}`,
            labels[name]!,
            "write",
            withoutAction(command),
            (params) => ({
              action: "script",
              script: {
                action: "command",
                command: { action: name, ...params },
              },
            }),
          );
      }
    } else {
      const labels: Record<string, string> = {
        list: "查找剧本",
        "read-production": "读取创作要求、目录和当前版本",
        "read-generation": "读取本次已固定的生成范围",
        "read-workflow": "读取当前请求和工作流资料包",
        "prepare-workflow": "固定目标、版本、依赖和生成预算，交给 Yao 继续",
        "submit-workflow": "校验并保存本次工作流成果，返回消息入口",
        "read-results": "核对本次已保存成果",
        "list-candidates":
          "分页列出已有条目的历史候选；不是本次生成结果，也不采纳候选",
        "read-candidate":
          "分页读取指定历史候选原文；候选不是正式正文，不扩大固定生成范围",
        "read-result": "读取本次确切成果",
        "read-item": "读取确切版本的剧本文稿",
        "read-source": "读取获准原作",
        issues: "读取结构检查结果",
        impact: "查询依赖影响范围",
      };
      add(
        `script.${action}`,
        labels[action]!,
        ["prepare-workflow", "submit-workflow"].includes(action)
          ? "write"
          : "read",
        withoutAction(schema),
        (params) => ({ action: "script", script: { action, ...params } }),
      );
    }
  }
  const isScriptDirectWrite = (op: Definition) =>
    [
      "script.create-production",
      "script.create-item",
      "script.revise-item",
      "script.restore-item",
    ].includes(op.id);
  const summary = (op: Definition) => ({
    id: op.id,
    domain: op.domain,
    title: op.title,
    effect: op.effect,
    ...(op.domain === "script" &&
    [
      "script.prepare-workflow",
      "script.submit-workflow",
      "script.read-workflow",
    ].includes(op.id)
      ? { harness: scriptStudioApplication.harness }
      : {}),
  });
  const byId = new Map(definitions.map((op) => [op.id, op]));
  if (byId.size !== definitions.length)
    throw new Error("Duplicate application operation");
  const byDomain = new Map<string, Definition[]>();
  for (const op of definitions) {
    if (!byDomain.has(op.domain)) byDomain.set(op.domain, []);
    byDomain.get(op.domain)!.push(op);
  }
  const lookup = (id: string) => {
    const op = byId.get(id);
    if (!op)
      throw new DomainError("not_found", "操作不存在，请重新发现可用操作。");
    return op;
  };
  return {
    list: (domain?: string) =>
      (domain ? (byDomain.get(domain) ?? []) : definitions).map(summary),
    find: (id: string) => {
      const item = byId.get(id);
      return item && summary(item);
    },
    required: (id: string, narrowed?: z.ZodObject) =>
      Object.entries((narrowed ?? lookup(id).parameters).shape)
        .filter(([, v]) => !(v as z.ZodType).safeParse(undefined).success)
        .map(([key]) => key),
    describe: (id: string) => {
      const op = lookup(id);
      return {
        ...summary(op),
        parameters: z.toJSONSchema(op.parameters, { io: "input" }),
        result:
          "返回原领域操作的结构化结果；写操作返回真实 receipt。受理/准备不等于生成或完成；必须核对保存结果与入口。",
        authority:
          "由 Host 从真实输入推导身份、项目、权限；参数不能选择操作者或伪造用户。调用与按钮共用领域校验。",
        ...(op.domain === "script"
          ? {
              workflow: isScriptDirectWrite(op)
                ? "用户明确要求创建、修改或回退时直接调用本操作，无需 Harness 或先打开工作室。使用真实版本与完整正文核对回执；回退追加新版本，不删除历史。保存不等于批准、锁稿或发布。"
                : "明确要求生成/改写/检查时选择本应用 Harness，由 Yao 完成意图→工具查找/准备→创作→检查/修订→直接保存当前正文，新输入准备明确传 submissionMode=current，每目标一个结果。用户可继续指导修改或回退，不需要采纳；历史在途契约保持不变。不要求先打开工作室或额外启用 Agent。讨论不保存；歧义才追问；真实项目或原作访问权限不足则说明缺口，不伪造资料来源或权利声明。",
            }
          : {}),
      };
    },
    invoke: (id: string, parameters: unknown) => {
      const op = lookup(id);
      return op.request(op.parameters.parse(parameters));
    },
  };
}
