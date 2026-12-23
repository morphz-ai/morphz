import { z } from "zod";
import { DomainError } from "../../core/src/model.js";
import {
  keychainDeleteInputSchema,
  keychainDeleteResponseSchema,
  keychainImportInputSchema,
  keychainInspectQuerySchema,
  keychainInspectResponseSchema,
  keychainPutInputSchema,
  keychainReadQuerySchema,
  keychainReadResponseSchema,
  keychainScopeOptionsQuerySchema,
  keychainScopeOptionsResponseSchema,
  managedSecretSchema,
  type KeychainDeleteResponse,
  type KeychainInspectResponse,
  type KeychainReadResponse,
  type KeychainScopeOptionsResponse,
  type ManagedSecret,
} from "../../core/src/keychain.js";
import type { RuntimeConfig } from "./runtime.js";

const runtimeScopeOptionsSchema = z.object({
  contexts: z
    .array(
      z.object({
        id: z.string().min(1),
        label: z.string().optional(),
      }),
    )
    .default([]),
  sessions: z
    .array(
      z.object({
        id: z.string().min(1),
        title: z.string().nullish(),
        context_id: z.string().nullish(),
      }),
    )
    .default([]),
  objectives: z
    .array(
      z.object({
        id: z.string().min(1),
        title: z.string().nullish(),
        summary: z.string().nullish(),
      }),
    )
    .default([]),
  execution_targets: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().nullish(),
        kind: z.string().nullish(),
      }),
    )
    .default([]),
  has_more: z.boolean().default(false),
  next_cursor: z.string().nullish(),
});

function sanitizeSecretError(status: number, method: string, detail: string): DomainError {
  const lower = detail.toLowerCase();
  if (status === 401 || status === 403) {
    return new DomainError("forbidden", "仅工作空间所有者可管理钥匙串。");
  }
  if (lower.includes("locked") || lower.includes("keychain") || lower.includes("keyring") || lower.includes("secret service")) {
    return new DomainError("invalid", "系统钥匙串当前不可用或已锁定，请解锁后重试。");
  }
  if (lower.includes("multiline")) {
    return new DomainError("invalid", "当前存储后端不支持包含换行的密钥值，请选择系统钥匙串或改为单行值。");
  }
  if (lower.includes("does not support importing")) {
    return new DomainError("invalid", "当前存储后端不支持导入已有别名。");
  }
  if (lower.includes("does not exist")) {
    return new DomainError("not_found", "未找到对应的密钥别名或存储对象。");
  }
  if (lower.includes("valid environment variable name") || lower.includes("invalid secret")) {
    return new DomainError("invalid", "密钥别名格式无效。请使用英文字母或下划线开头，仅含字母、数字与下划线。");
  }
  if (lower.includes("scope")) {
    return new DomainError("invalid", "密钥作用域参数无效，请重新选择作用域后再试。");
  }
  if (status === 404) {
    return new DomainError("not_found", "未找到请求的钥匙串记录。");
  }
  if (status === 409) {
    return new DomainError("conflict", "钥匙串状态已变化，请刷新后重试。");
  }
  return new DomainError(
    "invalid",
    method === "GET"
      ? "暂时无法读取钥匙串信息，请稍后重试。"
      : "未能完成钥匙串操作，请刷新状态后重试。",
  );
}

/**
 * Host-only facade over Runtime's operator-authorized `/api/admin/secrets*` endpoints.
 * Never returns plaintext values, raw upstream errors, or exposes secret management to Agents.
 */
export class RuntimeKeychainService {
  constructor(
    private readonly configuration: () => RuntimeConfig,
    private readonly transport: typeof fetch = (...args) =>
      globalThis.fetch(...args),
    private readonly allowCloudOwnerKeychain: boolean | (() => boolean) = false,
  ) {}

  private cloudOwnerEnabled(): boolean {
    return typeof this.allowCloudOwnerKeychain === "function"
      ? this.allowCloudOwnerKeychain()
      : this.allowCloudOwnerKeychain;
  }

  private async request(
    path: string,
    signal: AbortSignal,
    assertActive: () => void,
    method = "GET",
    body?: unknown,
  ): Promise<unknown> {
    assertActive();
    signal.throwIfAborted();
    const config = this.configuration();
    if (
      config.identityMode &&
      !(this.cloudOwnerEnabled() && config.operatorToken)
    ) {
      throw new DomainError("forbidden", "仅工作空间所有者可管理钥匙串。");
    }
    const authToken = config.identityMode ? config.operatorToken! : config.token;
    let response: Response;
    try {
      response = await this.transport(config.url + path, {
        method,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new DomainError(
        "invalid",
        method === "GET"
          ? "暂时无法读取钥匙串信息，请检查连接后重试。"
          : "未能确认钥匙串操作结果，请刷新列表核对。",
      );
    }
    assertActive();
    signal.throwIfAborted();
    if (this.configuration() !== config) {
      throw new DomainError("conflict", "连接已更新，请重新打开钥匙串。");
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw sanitizeSecretError(response.status, method, detail);
    }
    return response.json();
  }

  async read(
    rawQuery: unknown,
    signal: AbortSignal,
    assertActive: () => void,
  ): Promise<KeychainReadResponse> {
    const query = keychainReadQuerySchema.parse(rawQuery ?? {});
    const search = new URLSearchParams({
      collection: query.collection,
      limit: String(query.limit ?? 50),
    });
    if (query.backend) search.set("backend", query.backend);
    if (query.cursor) search.set("cursor", query.cursor);
    const data = await this.request(
      `/api/admin/secrets?${search}`,
      signal,
      assertActive,
      "GET",
    );
    return keychainReadResponseSchema.parse(data);
  }

  async scopeOptions(
    rawQuery: unknown,
    signal: AbortSignal,
    assertActive: () => void,
  ): Promise<KeychainScopeOptionsResponse> {
    const query = keychainScopeOptionsQuerySchema.parse(rawQuery);
    if (query.scopeKind === "runtime") {
      return keychainScopeOptionsResponseSchema.parse({
        scopeKind: "runtime",
        items: [],
        has_more: false,
        next_cursor: null,
      });
    }
    const search = new URLSearchParams({
      scope_kind: query.scopeKind,
      limit: String(query.limit ?? 50),
    });
    if (query.contextId) search.set("context_id", query.contextId);
    if (query.principalId) search.set("principal_id", query.principalId);
    if (query.cursor) search.set("cursor", query.cursor);
    const raw = runtimeScopeOptionsSchema.parse(
      await this.request(
        `/api/admin/secrets/scope-options?${search}`,
        signal,
        assertActive,
        "GET",
      ),
    );
    const items =
      query.scopeKind === "context"
        ? raw.contexts.map((c) => ({ id: c.id, label: c.label?.trim() || c.id }))
        : query.scopeKind === "session"
          ? raw.sessions.map((s) => ({
              id: s.id,
              label: s.title?.trim() || s.id,
              ...(s.context_id ? { subtitle: s.context_id } : {}),
            }))
          : query.scopeKind === "objective"
            ? raw.objectives.map((o) => ({
                id: o.id,
                label: o.title?.trim() || o.summary?.trim() || o.id,
              }))
            : raw.execution_targets.map((t) => ({
                id: t.id,
                label: t.name?.trim() || t.id,
                ...(t.kind ? { subtitle: t.kind } : {}),
              }));
    return keychainScopeOptionsResponseSchema.parse({
      scopeKind: query.scopeKind,
      items,
      has_more: raw.has_more,
      next_cursor: raw.next_cursor ?? null,
    });
  }

  async inspect(
    rawQuery: unknown,
    signal: AbortSignal,
    assertActive: () => void,
  ): Promise<KeychainInspectResponse> {
    const query = keychainInspectQuerySchema.parse(rawQuery);
    const search = new URLSearchParams({
      collection: "secrets",
      name: query.name,
      limit: "1",
    });
    const parsed = keychainReadResponseSchema.parse(
      await this.request(
        `/api/admin/secrets?${search}`,
        signal,
        assertActive,
        "GET",
      ),
    );
    const secret = parsed.secrets.find((item) => item.name === query.name) ?? null;
    return keychainInspectResponseSchema.parse({
      exists: secret !== null,
      secret,
    });
  }

  async put(
    rawInput: unknown,
    signal: AbortSignal,
    assertActive: () => void,
  ): Promise<ManagedSecret> {
    const input = keychainPutInputSchema.parse(rawInput);
    const payload: Record<string, unknown> = {
      name: input.name,
      value: input.value,
      scope_kind: input.scopeKind,
      ...(input.scopeId !== undefined ? { scope_id: input.scopeId } : {}),
      ...(input.valueBackend !== undefined
        ? { value_backend: input.valueBackend }
        : {}),
    };
    const data = await this.request(
      "/api/admin/secrets",
      signal,
      assertActive,
      "POST",
      payload,
    );
    return managedSecretSchema.parse(data);
  }

  async importSecret(
    rawInput: unknown,
    signal: AbortSignal,
    assertActive: () => void,
  ): Promise<ManagedSecret> {
    const input = keychainImportInputSchema.parse(rawInput);
    const payload: Record<string, unknown> = {
      name: input.name,
      scope_kind: input.scopeKind,
      ...(input.scopeId !== undefined ? { scope_id: input.scopeId } : {}),
      value_backend: input.valueBackend,
    };
    const data = await this.request(
      "/api/admin/secrets/import",
      signal,
      assertActive,
      "POST",
      payload,
    );
    return managedSecretSchema.parse(data);
  }

  async deleteSecret(
    rawInput: unknown,
    signal: AbortSignal,
    assertActive: () => void,
  ): Promise<KeychainDeleteResponse> {
    const input = keychainDeleteInputSchema.parse(rawInput);
    const data = await this.request(
      `/api/admin/secrets/${encodeURIComponent(input.name)}`,
      signal,
      assertActive,
      "DELETE",
    );
    return keychainDeleteResponseSchema.parse(data);
  }
}
