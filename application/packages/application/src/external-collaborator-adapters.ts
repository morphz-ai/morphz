import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { CollaboratorInvocationPermissionMode } from "../../core/src/collaborators.js";
import { DomainError } from "../../core/src/model.js";
import type {
  DriverLaunchRequest,
  DriverLaunchSpec,
  DriverStreamState,
  OutboundDriverAdapter,
} from "./collaborator-invoker.js";

export const EXTERNAL_ADAPTERS_FILENAME = "collaborator-adapters.json";
export const EXTERNAL_ADAPTERS_ENV_VAR = "MORPHZ_COLLABORATOR_ADAPTERS_FILE";

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_ADAPTERS = 50;
const MAX_BINDINGS = 200;
const MAX_ARGS = 64;
const MAX_ENV_ENTRIES = 64;

const FORBIDDEN_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "ELECTRON_RUN_AS_NODE",
  "IFS",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
]);

const KNOWN_PLACEHOLDERS = new Set([
  "prompt",
  "cwd",
  "permissionMode",
  "resumeSessionId",
  "collaboratorId",
  "invocationId",
  "conversationId",
]);

const adapterIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "适配器 ID 只能包含字母、数字、点、下划线和短横线");

const safeArgStringSchema = z
  .string()
  .max(2000)
  .refine((val) => !val.includes("\0"), "参数不能包含空字符");

const permissionFlagMapSchema = z
  .object({
    readonly: safeArgStringSchema.min(1).optional(),
    "workspace-write": safeArgStringSchema.min(1).optional(),
    "full-access": safeArgStringSchema.min(1).optional(),
  })
  .strict();

export const externalCollaboratorAdapterConfigSchema = z
  .object({
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((val) => !val.includes("\0"), "displayName 不能包含空字符")
      .optional(),
    command: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .refine((val) => !val.includes("\0"), "command 不能包含空字符")
      .refine((val) => isAbsolute(val), "command 必须是绝对路径"),
    args: z.array(safeArgStringSchema).max(MAX_ARGS).default([]),
    resumeArgs: z.array(safeArgStringSchema).max(MAX_ARGS).optional(),
    extraDirArg: z
      .string()
      .min(1)
      .max(100)
      .refine((val) => !/[\s\0]/.test(val), "extraDirArg 不能包含空白或空字符")
      .optional(),
    promptTransport: z.enum(["stdin", "arg"]).default("stdin"),
    outputFormat: z.enum(["morphz-jsonl", "text"]).default("morphz-jsonl"),
    permissionFlagMap: permissionFlagMapSchema.optional(),
    env: z
      .record(
        z
          .string()
          .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "环境变量名无效")
          .refine(
            (key) => !FORBIDDEN_ENV_KEYS.has(key.toUpperCase()),
            "禁止覆盖危险的运行时环境变量",
          ),
        z
          .string()
          .max(4000)
          .refine((val) => !val.includes("\0"), "环境变量值不能包含空字符"),
      )
      .optional()
      .refine(
        (env) => !env || Object.keys(env).length <= MAX_ENV_ENTRIES,
        `环境变量数量不能超过 ${MAX_ENV_ENTRIES}`,
      ),
  })
  .strict();

export type ExternalCollaboratorAdapterConfig = z.infer<
  typeof externalCollaboratorAdapterConfigSchema
>;

export const externalCollaboratorAdaptersFileSchema = z
  .object({
    version: z.literal(1),
    adapters: z
      .record(adapterIdSchema, externalCollaboratorAdapterConfigSchema)
      .refine(
        (obj) => Object.keys(obj).length <= MAX_ADAPTERS,
        `适配器数量不能超过 ${MAX_ADAPTERS}`,
      ),
    bindings: z
      .record(z.string().trim().min(1).max(120), adapterIdSchema)
      .refine(
        (obj) => Object.keys(obj).length <= MAX_BINDINGS,
        `绑定数量不能超过 ${MAX_BINDINGS}`,
      )
      .default({}),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    for (const [collabId, adapterId] of Object.entries(cfg.bindings)) {
      if (!Object.hasOwn(cfg.adapters, adapterId)) {
        ctx.addIssue({
          code: "custom",
          path: ["bindings", collabId],
          message: `绑定的适配器「${adapterId}」未在 adapters 中定义`,
        });
      }
    }
    for (const [adapterId, adapter] of Object.entries(cfg.adapters)) {
      for (const field of ["args", "resumeArgs"] as const) {
        const list = adapter[field];
        if (!list) continue;
        list.forEach((item, index) => {
          for (const match of item.matchAll(/\{\{([^}]*)\}\}/g)) {
            const name = (match[1] ?? "").trim();
            if (!KNOWN_PLACEHOLDERS.has(name)) {
              ctx.addIssue({
                code: "custom",
                path: ["adapters", adapterId, field, index],
                message: `包含未知模板占位符 {{${name}}}`,
              });
            }
          }
        });
      }
    }
  });

export type ExternalCollaboratorAdaptersFile = z.infer<
  typeof externalCollaboratorAdaptersFileSchema
>;

export type ExternalAdapterFailureCode =
  | "missing_config"
  | "invalid_config"
  | "missing_collaborator_id"
  | "missing_binding"
  | "unknown_adapter"
  | "invalid_command";

export type ExternalAdapterResolution =
  | {
      ok: true;
      adapterId: string;
      displayName: string;
      command: string;
      adapter: OutboundDriverAdapter;
    }
  | {
      ok: false;
      code: ExternalAdapterFailureCode;
      reason: string;
    };

function safeJsonParseObject(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function mapPermissionValue(
  mode: CollaboratorInvocationPermissionMode,
  flagMap?: ExternalCollaboratorAdapterConfig["permissionFlagMap"],
): string {
  return flagMap?.[mode] ?? mode;
}

function expandTemplateArg(
  template: string,
  values: Record<string, string>,
): { value: string; usedPrompt: boolean } {
  let usedPrompt = false;
  const value = template.replace(/\{\{([^}]*)\}\}/g, (_full, rawName: string) => {
    const name = rawName.trim();
    if (!KNOWN_PLACEHOLDERS.has(name)) {
      throw new DomainError("invalid", `外置适配器包含未知占位符：{{${name}}}`);
    }
    if (name === "prompt") usedPrompt = true;
    if (name === "resumeSessionId" && !values.resumeSessionId) {
      throw new DomainError(
        "invalid",
        "外置适配器模板要求 resumeSessionId，但本次未指定续接会话。",
      );
    }
    return values[name] ?? "";
  });
  return { value, usedPrompt };
}

function verifyExecutableCommand(command: string): { ok: true; path: string } | { ok: false; reason: string } {
  if (!isAbsolute(command)) {
    return { ok: false, reason: "外置适配器 command 必须是绝对路径" };
  }
  let realPath: string;
  try {
    realPath = realpathSync(command);
  } catch {
    return { ok: false, reason: "外置适配器可执行文件不存在或无法访问" };
  }
  try {
    if (!statSync(realPath).isFile()) {
      return { ok: false, reason: "外置适配器 command 不是普通文件" };
    }
  } catch {
    return { ok: false, reason: "无法读取外置适配器文件状态" };
  }
  if (process.platform !== "win32") {
    try {
      accessSync(realPath, constants.X_OK);
    } catch {
      return { ok: false, reason: "外置适配器文件缺少可执行权限" };
    }
  }
  return { ok: true, path: realPath };
}

function createExternalAdapter(
  adapterId: string,
  config: ExternalCollaboratorAdapterConfig,
): OutboundDriverAdapter {
  const displayName = config.displayName ?? adapterId;
  return {
    id: "custom",
    binaryName: adapterId,
    displayName,
    lineMode: config.outputFormat === "morphz-jsonl" ? "jsonl" : "text",
    buildInvocation(req: DriverLaunchRequest): DriverLaunchSpec {
      const hasResume = Boolean(req.resumeSessionId?.trim());
      const argsHaveResumePlaceholder = config.args.some((item) =>
        item.includes("{{resumeSessionId}}"),
      );
      let rawArgs: string[];
      if (hasResume) {
        if (config.resumeArgs) {
          rawArgs = config.resumeArgs;
        } else if (argsHaveResumePlaceholder) {
          rawArgs = config.args;
        } else {
          throw new DomainError(
            "invalid",
            `外置适配器「${displayName}」未配置 resumeArgs，不支持续接已有会话。`,
          );
        }
      } else {
        if (argsHaveResumePlaceholder) {
          throw new DomainError(
            "invalid",
            `外置适配器「${displayName}」的 args 包含 {{resumeSessionId}}，但本次未指定续接会话。`,
          );
        }
        rawArgs = config.args;
      }

      const values: Record<string, string> = {
        prompt: req.prompt,
        cwd: req.cwd,
        permissionMode: mapPermissionValue(
          req.permissionMode,
          config.permissionFlagMap,
        ),
        resumeSessionId: req.resumeSessionId?.trim() ?? "",
        collaboratorId: req.collaboratorId ?? "",
        invocationId: req.invocationId ?? "",
        conversationId: req.conversationId ?? "",
      };

      const expandedArgs: string[] = [];
      let usedPrompt = false;
      for (const template of rawArgs) {
        const result = expandTemplateArg(template, values);
        expandedArgs.push(result.value);
        if (result.usedPrompt) usedPrompt = true;
      }

      if (config.extraDirArg && req.extraDirs.length > 0) {
        for (const dir of req.extraDirs) {
          expandedArgs.push(config.extraDirArg, dir);
        }
      }

      let stdin: string | undefined;
      if (config.promptTransport === "arg") {
        if (!usedPrompt) {
          expandedArgs.push(req.prompt);
        }
      } else if (!usedPrompt) {
        stdin = req.prompt;
      }

      return {
        args: expandedArgs,
        ...(stdin !== undefined ? { stdin } : {}),
        ...(config.env && Object.keys(config.env).length > 0
          ? { env: { ...config.env } }
          : {}),
      };
    },
    parseStdoutLine(line: string, state: DriverStreamState): void {
      if (config.outputFormat === "text") {
        state.rawStdoutLines.push(line);
        const trimmed = line.trim();
        if (trimmed) {
          state.progressText = trimmed.slice(0, 140);
        }
        return;
      }

      const obj = safeJsonParseObject(line);
      if (!obj) {
        if (line.trim()) {
          state.rawStdoutLines.push(line);
        }
        return;
      }

      const sessionId =
        asNonEmptyString(obj.session_id) ??
        asNonEmptyString(obj.external_session_id) ??
        asNonEmptyString(obj.thread_id);
      if (sessionId) {
        state.externalSessionId = sessionId;
      }

      const type = asNonEmptyString(obj.type);
      if (type === "session") {
        const text = asNonEmptyString(obj.text);
        if (text) state.progressText = text.slice(0, 140);
        return;
      }
      if (type === "progress") {
        const text =
          asNonEmptyString(obj.text) ?? asNonEmptyString(obj.message);
        if (text) state.progressText = text.slice(0, 140);
        return;
      }
      if (type === "message") {
        const text =
          asNonEmptyString(obj.text) ?? asNonEmptyString(obj.content);
        if (text) {
          state.messageTexts.push(text);
          state.progressText = "已生成回复";
        }
        return;
      }
      if (type === "error") {
        state.isError = true;
        state.errorText =
          asNonEmptyString(obj.message) ??
          asNonEmptyString(obj.error) ??
          asNonEmptyString(obj.text) ??
          `外置适配器「${displayName}」报告错误`;
        state.progressText = "执行失败";
        return;
      }
      if (type === "result") {
        if (obj.is_error === true) {
          state.isError = true;
          state.errorText =
            asNonEmptyString(obj.error) ??
            asNonEmptyString(obj.message) ??
            asNonEmptyString(obj.text) ??
            `外置适配器「${displayName}」报告执行失败`;
          state.progressText = "执行失败";
          return;
        }
        const text =
          asNonEmptyString(obj.text) ??
          asNonEmptyString(obj.result) ??
          asNonEmptyString(obj.output);
        if (text) {
          state.finalOutput = text;
        }
        state.progressText = "已完成";
      }
    },
  };
}

export function resolveExternalAdaptersConfigPath(options: {
  explicitPath?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
}): { path: string | null; error?: string } {
  if (options.explicitPath !== undefined) {
    const trimmed = options.explicitPath.trim();
    if (!trimmed) return { path: null };
    if (!isAbsolute(trimmed)) {
      return { path: null, error: "外置适配器配置文件路径必须是绝对路径" };
    }
    return { path: trimmed };
  }
  const fromEnv = options.env?.[EXTERNAL_ADAPTERS_ENV_VAR];
  if (fromEnv !== undefined) {
    const trimmed = fromEnv.trim();
    if (!trimmed) return { path: null };
    if (!isAbsolute(trimmed)) {
      return {
        path: null,
        error: `${EXTERNAL_ADAPTERS_ENV_VAR} 必须是绝对路径`,
      };
    }
    return { path: trimmed };
  }
  if (options.dataDir) {
    return { path: join(options.dataDir, EXTERNAL_ADAPTERS_FILENAME) };
  }
  return { path: null };
}

type CacheEntry = {
  path: string;
  mtimeMs: number;
  size: number;
  result:
    | { ok: true; config: ExternalCollaboratorAdaptersFile }
    | { ok: false; code: "invalid_config"; reason: string };
};

/** On-demand, fail-closed loader for local out-of-repo collaborator adapters.
 * Caches by (path, mtimeMs, size) with zero background polling or idle I/O. */
export class ExternalCollaboratorAdapterRegistry {
  private cache: CacheEntry | null = null;
  private readonly configPath: string | null;
  private readonly pathError?: string;

  constructor(options: {
    explicitPath?: string;
    dataDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {}) {
    const resolved = resolveExternalAdaptersConfigPath(options);
    this.configPath = resolved.path;
    this.pathError = resolved.error;
  }

  getConfigPath(): string | null {
    return this.configPath;
  }

  private loadConfig():
    | { ok: true; config: ExternalCollaboratorAdaptersFile }
    | { ok: false; code: "missing_config" | "invalid_config"; reason: string } {
    if (this.pathError) {
      return { ok: false, code: "invalid_config", reason: this.pathError };
    }
    if (!this.configPath) {
      return {
        ok: false,
        code: "missing_config",
        reason: `未配置本机外置协作适配器（${EXTERNAL_ADAPTERS_FILENAME}）`,
      };
    }
    if (!existsSync(this.configPath)) {
      this.cache = null;
      return {
        ok: false,
        code: "missing_config",
        reason: `未在本机找到外置协作适配器配置（${EXTERNAL_ADAPTERS_FILENAME}）`,
      };
    }
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(this.configPath);
    } catch {
      this.cache = null;
      return {
        ok: false,
        code: "invalid_config",
        reason: "无法读取外置协作适配器配置文件状态",
      };
    }
    if (!stats.isFile()) {
      this.cache = null;
      return {
        ok: false,
        code: "invalid_config",
        reason: "外置协作适配器配置路径不是普通文件",
      };
    }
    if (stats.size > MAX_CONFIG_BYTES) {
      this.cache = null;
      return {
        ok: false,
        code: "invalid_config",
        reason: "外置协作适配器配置文件超过 256 KiB 上限",
      };
    }
    if (
      this.cache &&
      this.cache.path === this.configPath &&
      this.cache.mtimeMs === stats.mtimeMs &&
      this.cache.size === stats.size
    ) {
      return this.cache.result;
    }

    let rawText: string;
    try {
      rawText = readFileSync(this.configPath, "utf8");
    } catch {
      const failure = {
        ok: false as const,
        code: "invalid_config" as const,
        reason: "无法读取外置协作适配器配置文件",
      };
      this.cache = {
        path: this.configPath,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        result: failure,
      };
      return failure;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      const failure = {
        ok: false as const,
        code: "invalid_config" as const,
        reason: "外置协作适配器配置文件不是合法 JSON",
      };
      this.cache = {
        path: this.configPath,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        result: failure,
      };
      return failure;
    }

    const parsed = externalCollaboratorAdaptersFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const fieldPath = issue?.path?.length ? issue.path.join(".") : "root";
      const failure = {
        ok: false as const,
        code: "invalid_config" as const,
        reason: `外置协作适配器配置无效（${fieldPath}）：${issue?.message ?? "格式错误"}`,
      };
      this.cache = {
        path: this.configPath,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        result: failure,
      };
      return failure;
    }

    const success = { ok: true as const, config: parsed.data };
    this.cache = {
      path: this.configPath,
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      result: success,
    };
    return success;
  }

  resolveForCollaborator(collaboratorId?: string): ExternalAdapterResolution {
    const loaded = this.loadConfig();
    if (!loaded.ok) return loaded;

    if (!collaboratorId || !collaboratorId.trim()) {
      return {
        ok: false,
        code: "missing_collaborator_id",
        reason: "外置适配器必须按协作者 ID 显式绑定后才能使用",
      };
    }

    const adapterId = Object.hasOwn(loaded.config.bindings, collaboratorId)
      ? loaded.config.bindings[collaboratorId]
      : undefined;
    if (!adapterId) {
      return {
        ok: false,
        code: "missing_binding",
        reason: `协作者尚未在 ${EXTERNAL_ADAPTERS_FILENAME} 的 bindings 中绑定外置适配器`,
      };
    }

    const adapterConfig = Object.hasOwn(loaded.config.adapters, adapterId)
      ? loaded.config.adapters[adapterId]
      : undefined;
    if (!adapterConfig) {
      return {
        ok: false,
        code: "unknown_adapter",
        reason: `未找到已绑定的外置适配器「${adapterId}」`,
      };
    }

    const executable = verifyExecutableCommand(adapterConfig.command);
    if (!executable.ok) {
      return {
        ok: false,
        code: "invalid_command",
        reason: `外置适配器「${adapterConfig.displayName ?? adapterId}」不可用：${executable.reason}`,
      };
    }

    return {
      ok: true,
      adapterId,
      displayName: adapterConfig.displayName ?? adapterId,
      command: executable.path,
      adapter: createExternalAdapter(adapterId, adapterConfig),
    };
  }
}
