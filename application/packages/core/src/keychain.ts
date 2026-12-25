import { z } from "zod";
import { executionScopeSchema } from "./execution.js";

export const secretAliasRegex = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export const secretScopeKindSchema = z.enum([
  "runtime",
  "context",
  "session",
  "objective",
  "execution_target",
]);
export type SecretScopeKind = z.infer<typeof secretScopeKindSchema>;

export const secretKindSchema = z.enum([
  "api_key",
  "password",
  "token",
  "private_key",
  "other",
]);
export type SecretKind = z.infer<typeof secretKindSchema>;

export const managedSecretSchema = z.object({
  name: z.string().regex(secretAliasRegex),
  secret_ref: z.string().min(1),
  scope_kind: secretScopeKindSchema,
  scope_id: z.string().nullish(),
  value_backend: z.string().min(1),
  created_at: z.string(),
  updated_at: z.string(),
});
export type ManagedSecret = z.infer<typeof managedSecretSchema>;

export const secretBackendStatusSchema = z.object({
  id: z.string().min(1),
  storage_kind: z.string().min(1),
  available: z.boolean().nullable().optional(),
  writable: z.boolean().nullable().optional(),
  checked: z.boolean().optional(),
  supports_import: z.boolean(),
  detail: z.string(),
});
export type SecretBackendStatus = z.infer<typeof secretBackendStatusSchema>;

export const secretImportCandidateSchema = z.object({
  name: z.string().min(1),
  value_backend: z.string().min(1),
});
export type SecretImportCandidate = z.infer<typeof secretImportCandidateSchema>;

export const secretUseAuditRecordSchema = z.object({
  name: z.string().min(1),
  secret_ref: z.string().min(1),
  value_backend: z.string().min(1),
  context_id: z.string().nullish(),
  session_id: z.string().nullish(),
  objective_id: z.string().nullish(),
  target_id: z.string().nullish(),
  used_at: z.string(),
});
export type SecretUseAuditRecord = z.infer<typeof secretUseAuditRecordSchema>;

export const keychainCollectionSchema = z.enum([
  "secrets",
  "backends",
  "imports",
  "usage",
]);
export type KeychainCollection = z.infer<typeof keychainCollectionSchema>;

export const keychainReadQuerySchema = z
  .object({
    collection: keychainCollectionSchema.default("secrets"),
    backend: z.string().min(1).max(128).optional(),
    cursor: z.string().min(1).max(8192).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.collection === "imports" && !value.backend) {
      ctx.addIssue({
        code: "custom",
        path: ["backend"],
        message: "请选择要扫描导入候选的存储后端。",
      });
    }
    if (value.collection !== "imports" && value.backend !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["backend"],
        message: "仅导入候选查询支持指定存储后端。",
      });
    }
    if (value.collection === "usage" && value.cursor !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["cursor"],
        message: "最近使用记录不支持游标翻页。",
      });
    }
  });
export type KeychainReadQuery = z.infer<typeof keychainReadQuerySchema>;

export const keychainReadResponseSchema = z.object({
  collection: keychainCollectionSchema,
  secrets: z.array(managedSecretSchema).default([]),
  backends: z.array(secretBackendStatusSchema).default([]),
  import_candidates: z.array(secretImportCandidateSchema).default([]),
  recent_usage: z.array(secretUseAuditRecordSchema).default([]),
  default_value_backend: z.string().min(1),
  has_more: z.boolean().default(false),
  next_cursor: z.string().nullish(),
  backends_has_more: z.boolean().optional(),
  backends_next_cursor: z.string().nullish(),
});
export type KeychainReadResponse = z.infer<typeof keychainReadResponseSchema>;

export const keychainScopeOptionsQuerySchema = z
  .object({
    scopeKind: secretScopeKindSchema,
    contextId: z.string().min(1).max(256).optional(),
    principalId: z.string().min(1).max(256).optional(),
    cursor: z.string().min(1).max(8192).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type KeychainScopeOptionsQuery = z.infer<
  typeof keychainScopeOptionsQuerySchema
>;

export const keychainScopeOptionItemSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    subtitle: z.string().optional(),
  })
  .strict();
export type KeychainScopeOptionItem = z.infer<
  typeof keychainScopeOptionItemSchema
>;

export const keychainScopeOptionsResponseSchema = z.object({
  scopeKind: secretScopeKindSchema,
  items: z.array(keychainScopeOptionItemSchema),
  has_more: z.boolean().default(false),
  next_cursor: z.string().nullish(),
});
export type KeychainScopeOptionsResponse = z.infer<
  typeof keychainScopeOptionsResponseSchema
>;

export const keychainInspectQuerySchema = z
  .object({
    name: z.string().trim().regex(secretAliasRegex, "密钥别名格式无效。"),
  })
  .strict();
export type KeychainInspectQuery = z.infer<typeof keychainInspectQuerySchema>;

export const keychainInspectResponseSchema = z.object({
  exists: z.boolean(),
  secret: managedSecretSchema.nullable(),
});
export type KeychainInspectResponse = z.infer<
  typeof keychainInspectResponseSchema
>;

export const keychainPutInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .regex(
        secretAliasRegex,
        "别名需以英文字母或下划线开头，仅包含字母、数字与下划线（最长 128 位）。",
      ),
    value: z
      .string()
      .min(1, "请输入密钥值。")
      .max(65536, "密钥值长度超出上限。")
      .refine((v) => !v.includes("\0"), "密钥值不能包含空字符。"),
    scopeKind: secretScopeKindSchema,
    scopeId: z.string().trim().min(1).max(256).optional(),
    valueBackend: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.scopeKind === "runtime" && value.scopeId !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["scopeId"],
        message: "全局作用域不能指定具体对象。",
      });
    }
    if (value.scopeKind !== "runtime" && !value.scopeId) {
      ctx.addIssue({
        code: "custom",
        path: ["scopeId"],
        message: "请为当前作用域选择具体绑定对象。",
      });
    }
  });
export type KeychainPutInput = z.infer<typeof keychainPutInputSchema>;

export const keychainImportInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .regex(secretAliasRegex, "别名格式无效。"),
    scopeKind: secretScopeKindSchema,
    scopeId: z.string().trim().min(1).max(256).optional(),
    valueBackend: z.string().trim().min(1).max(128),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.scopeKind === "runtime" && value.scopeId !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["scopeId"],
        message: "全局作用域不能指定具体对象。",
      });
    }
    if (value.scopeKind !== "runtime" && !value.scopeId) {
      ctx.addIssue({
        code: "custom",
        path: ["scopeId"],
        message: "请为当前作用域选择具体绑定对象。",
      });
    }
  });
export type KeychainImportInput = z.infer<typeof keychainImportInputSchema>;

export const keychainDeleteInputSchema = z
  .object({
    name: z.string().trim().regex(secretAliasRegex, "别名格式无效。"),
  })
  .strict();
export type KeychainDeleteInput = z.infer<typeof keychainDeleteInputSchema>;

export const keychainDeleteResponseSchema = z.object({
  name: z.string().min(1),
  deleted: z.boolean(),
});
export type KeychainDeleteResponse = z.infer<
  typeof keychainDeleteResponseSchema
>;

export const keychainFulfillSecretRequestInputSchema = z
  .object({
    scope: executionScopeSchema,
    approvalId: z.string().min(1).max(256),
    fingerprint: z.string().min(1).max(256),
    mode: z.enum(["provide", "use_existing"]),
    name: z
      .string()
      .trim()
      .regex(secretAliasRegex, "密钥别名格式无效。"),
    value: z
      .string()
      .min(1, "请输入密钥值。")
      .max(65536, "密钥值长度超出上限。")
      .refine((v) => !v.includes("\0"), "密钥值不能包含空字符。")
      .optional(),
    scopeKind: secretScopeKindSchema.optional(),
    scopeId: z.string().trim().min(1).max(256).optional(),
    valueBackend: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.mode === "provide") {
      if (!input.value) {
        ctx.addIssue({
          code: "custom",
          path: ["value"],
          message: "请输入密钥值。",
        });
      }
      if (!input.scopeKind) {
        ctx.addIssue({
          code: "custom",
          path: ["scopeKind"],
          message: "请选择密钥可用范围。",
        });
      }
      if (input.scopeKind === "runtime" && input.scopeId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["scopeId"],
          message: "全局作用域不能指定具体对象。",
        });
      }
    } else if (input.value !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: "使用已有密钥时不应提交明文值。",
      });
    }
  });
export type KeychainFulfillSecretRequestInput = z.infer<
  typeof keychainFulfillSecretRequestInputSchema
>;

export const keychainFulfillSecretRequestResponseSchema = z.object({
  status: z.literal("fulfilled"),
  approvalId: z.string().min(1),
  secret: managedSecretSchema,
});
export type KeychainFulfillSecretRequestResponse = z.infer<
  typeof keychainFulfillSecretRequestResponseSchema
>;
