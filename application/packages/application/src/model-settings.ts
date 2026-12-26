import { createHash } from "node:crypto";
import { z } from "zod";
import { DomainError } from "../../core/src/model.js";
import {
  modelOptionSchema,
  reasoningEffortSchema,
  reasoningLevels,
  resolveReasoningEffort,
} from "../../core/src/inference.js";
import {
  apiConnectionSettingsSchema,
  apiProtocolSchema,
  modelSettingsActionSchema,
  type ModelSettingsSnapshot,
  type ModelSettingsResult,
} from "../../core/src/model-settings.js";
import type { RuntimeConfig } from "./runtime.js";

// Kept in the host. Never return provider headers, credential references or raw
// upstream errors to the renderer, tools, workspace snapshots or receipts.
const profile = z.record(z.string(), z.unknown());
const providersSchema = z.object({
  selected_model_alias: z.string().optional(),
  allowed_evaluation_models: z.array(z.string()).optional(),
  auth_adapters: z
    .array(z.object({ id: z.string(), stability: z.string().optional() }))
    .default([]),
  provider_instances: z
    .record(
      z.string(),
      z.object({
        models: z.record(z.string(), profile).default({}),
      }),
    )
    .default({}),
  auth_accounts: z.record(
    z.string(),
    z.object({
      config: z.object({
        label: z.string().nullish(),
        provider: z.string().nullish(),
      }),
      effective_enabled: z.boolean(),
      oauth: z.boolean(),
      authenticated: z.boolean(),
      state: z.object({ status: z.string() }).nullish(),
    }),
  ),
  model_routes: z
    .record(
      z.string(),
      z.object({
        display_alias: z.string().nullish(),
        candidates: z.array(
          z.object({
            provider: z.string(),
            model: z.string(),
            account: z.string().nullish(),
          }),
        ),
      }),
    )
    .default({}),
  discovered_models: z
    .array(
      z.object({ auth_account_id: z.string(), physical_model: z.string() }),
    )
    .default([]),
});
type Providers = z.infer<typeof providersSchema>;
const inferenceSchema = z.object({
  model: z.string().default(""),
  models: z.array(z.string()).default([]),
  model_options: z.array(modelOptionSchema).optional(),
  reasoning_effort: z.string().nullish(),
});
const servicesSchema = z.object({
  services: z.array(z.object({ id: z.string(), auth_adapter: z.string() })),
});
const serviceNames: Record<string, string> = {
  codex: "ChatGPT / Codex",
  anthropic: "Claude",
  claude: "Claude",
  kimi: "Kimi",
  "kimi-ai": "Kimi (kimi.ai)",
  antigravity: "Google Antigravity",
  xai: "Grok",
};
function accountVersion(snapshot: Providers, accountId: string) {
  const account = snapshot.auth_accounts[accountId];
  return createHash("sha256")
    .update(
      JSON.stringify({
        account,
        models:
          snapshot.provider_instances[account?.config.provider ?? ""]?.models,
        routes: snapshot.model_routes,
      }),
    )
    .digest("hex");
}
function safeEndpoint(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DomainError("invalid", "请填写有效的 API 地址。");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
  )
    throw new DomainError(
      "invalid",
      "API 地址需使用 HTTPS；本机服务可使用 HTTP。地址不能包含凭据或查询参数。",
    );
  return url.toString().replace(/\/$/, "");
}

/** Small domain facade over the existing Runtime provider APIs, not a proxy. */
export class RuntimeModelSettings {
  private busy = false;
  // Login capabilities are owned by this application identity, never arbitrary
  // Runtime login IDs supplied by another window or an Agent.
  private logins = new Set<string>();
  // Cached account-scoped metadata returned by refresh-models so enabling a
  // newly discovered model persists declared reasoning/capacity profiles.
  private discoveredProfiles = new Map<
    string,
    Record<string, Record<string, unknown>>
  >();
  constructor(
    private configuration: () => RuntimeConfig,
    private readonly transport: typeof fetch = (...args) =>
      globalThis.fetch(...args),
    private readonly allowCloudOwnerModelSettings: boolean | (() => boolean) = false,
    private readonly onDefaultModelObserved?: (model: string) => void,
  ) {}
  private cloudOwnerEnabled(): boolean {
    return typeof this.allowCloudOwnerModelSettings === "function"
      ? this.allowCloudOwnerModelSettings()
      : this.allowCloudOwnerModelSettings;
  }
  private async request(
    path: string,
    signal: AbortSignal,
    assertActive: () => void,
    method = "GET",
    body?: unknown,
  ) {
    assertActive();
    signal.throwIfAborted();
    const config = this.configuration();
    if (config.identityMode && !(this.cloudOwnerEnabled() && config.operatorToken))
      throw new DomainError("forbidden", "此工作空间的模型由管理员管理。");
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
          ? "暂时无法读取模型设置，请检查连接后重试。"
          : "未能确认操作结果，请先刷新设置；已提交的操作不会回滚。",
      );
    }
    assertActive();
    signal.throwIfAborted();
    if (this.configuration() !== config)
      throw new DomainError("conflict", "连接已更新，请重新打开模型设置。");
    if (!response.ok) {
      // Cancelling an already expired/completed login is a successful no-op.
      // Otherwise the UI would trap users in an expired authorization screen.
      if (
        response.status === 404 &&
        method === "DELETE" &&
        /^\/api\/admin\/providers\/oauth\/[^/]+\/continue$/.test(path)
      )
        return undefined;
      if (response.status === 409 && path === "/api/admin/evaluation-model-policy")
        throw new DomainError("conflict", "模型授权或默认模型已变更，请刷新设置后重试。");
      if (response.status === 424) {
        // Only this Runtime-owned code selects the recovery copy. Never show
        // raw error messages: upstream failures may contain credentials.
        const failure = await response.json().catch(() => null);
        if (failure?.error?.code === "credential_missing")
          throw new DomainError(
            "invalid",
            "此 API 连接缺少密钥。请返回账号列表，打开「编辑连接」填写原 API Key 并保存，再读取模型。",
          );
      }
      if (
        response.status === 409 &&
        method === "DELETE" &&
        /^\/api\/admin\/providers\/accounts\/[^/]+$/.test(path)
      )
        throw new DomainError(
          "conflict",
          "无法删除此账号。它可能仍被其他智能体共用、来自外部配置，或是最后一个可用模型来源。请刷新设置后检查。",
        );
      if (
        !response.ok &&
        (path === "/api/admin/providers/oauth/start" ||
          /^\/api\/admin\/providers\/oauth\/[^/]+\/continue$/.test(path)) &&
        method === "POST" &&
        response.status !== 401 &&
        response.status !== 403
      ) {
        const detail = await response.text().catch(() => "");
        if (
          detail.includes("unsupported_country_region_territory") ||
          detail.includes("region is not supported")
        )
          throw new DomainError(
            "invalid",
            "当前运行服务所在地区不受该服务商支持（例如 OpenAI 不支持香港/大陆 IP），请切换运行服务区域或配置可用地区的出站代理后重试。",
          );
        if (
          detail.includes("device-code login") ||
          detail.includes("not enabled")
        )
          throw new DomainError(
            "invalid",
            "当前 ChatGPT 账号未开启 Codex 设备码登录。请先在 ChatGPT 设置 → 安全中开启设备码授权后重试。",
          );
        if (
          detail.includes("rejected the login request (HTTP 403)") ||
          detail.includes("blocked by the provider")
        )
          throw new DomainError(
            "invalid",
            "授权服务商拒绝了当前运行服务的登录请求（HTTP 403），可能是出口 IP 或所在地区受限，请检查网络或代理配置后重试。",
          );
        if (detail.includes("could not be reached from the Runtime server"))
          throw new DomainError(
            "invalid",
            "运行服务暂时无法连接到授权服务商，请检查出站网络或代理设置后重试。",
          );
        if (detail.includes("local callback port is already in use"))
          throw new DomainError(
            "invalid",
            "本机 OAuth 回调端口被占用，请关闭占用该端口的程序后重试。",
          );
        if (
          detail.includes("expired") ||
          detail.includes("invalid_grant") ||
          detail.includes("access_denied")
        )
          throw new DomainError(
            "invalid",
            "授权已失效、被拒绝或超时，请重新发起账号登录。",
          );
      }
      // Runtime/provider errors can echo keys, URLs or callback codes.
      throw new DomainError(
        response.status === 409
          ? "conflict"
          : response.status === 401 || response.status === 403
            ? "forbidden"
            : "invalid",
        response.status === 409
          ? "连接配置已被修改，请重新载入连接后再保存。"
          : response.status === 401 || response.status === 403
            ? "连接凭据无效或没有模型管理权限，请检查连接设置。"
            : response.status === 404
              ? "操作已失效或当前运行服务不支持，请刷新后重试。"
              : method === "GET"
                ? "未能读取模型设置，请重试。"
                : "运行服务未确认操作成功，请检查配置并刷新设置后重试。",
      );
    }
    const text = await response.text();
    assertActive();
    signal.throwIfAborted();
    return text ? (JSON.parse(text) as unknown) : undefined;
  }
  async read(
    signal: AbortSignal,
    assertActive: () => void,
  ): Promise<ModelSettingsSnapshot> {
    const [raw, inference, services, annotations] = await Promise.all([
      this.request("/api/admin/providers", signal, assertActive).then((v) =>
        providersSchema.parse(v),
      ),
      this.request("/api/admin/inference", signal, assertActive).then((v) =>
        inferenceSchema.parse(v),
      ),
      this.request(
        "/api/admin/providers/oauth/services",
        signal,
        assertActive,
      )
        .then((v) => servicesSchema.parse(v))
        .catch(() => null),
      this.request(
        "/api/admin/response-annotations",
        signal,
        assertActive,
      ).then((value) => z.object({ mode: z.enum(["off", "on"]) }).parse(value)),
    ]);
    assertActive();
    signal.throwIfAborted();
    if (inference.model) this.onDefaultModelObserved?.(inference.model);
    const parsedReasoning = reasoningEffortSchema.safeParse(
      inference.reasoning_effort,
    );
    return {
      responseAnnotations: annotations.mode,
      ...(raw.selected_model_alias === inference.model &&
      raw.allowed_evaluation_models &&
      raw.allowed_evaluation_models.length <= 300
        ? { agentModels: raw.allowed_evaluation_models }
        : {}),
      catalog: {
        current: inference.model,
        options:
          inference.model_options ??
          inference.models.map((id) => ({ id, label: id })),
        reasoning: {
          current: parsedReasoning.success ? parsedReasoning.data : null,
          levels: reasoningEffortSchema.options,
        },
      },
      accounts: Object.entries(raw.auth_accounts)
        .filter(
          ([, a]) =>
            !a.oauth || a.authenticated || a.state?.status === "disabled",
        )
        .map(([id, a]) => {
          const enabled = new Set(
            Object.values(raw.model_routes).flatMap((r) =>
              r.candidates
                .filter(
                  (c) =>
                    c.account === id ||
                    (!c.account && c.provider === a.config.provider),
                )
                .map((c) => c.model),
            ),
          );
          const available = new Set([
            ...enabled,
            ...raw.discovered_models
              .filter((m) => m.auth_account_id === id)
              .map((m) => m.physical_model),
          ]);
          return {
            id,
            label: a.config.label || (a.oauth ? "订阅账号" : "API 连接"),
            kind: a.oauth ? "oauth" : "api",
            state: !a.effective_enabled
              ? "disabled"
              : a.oauth
                ? a.authenticated
                  ? "ready"
                  : "needs-login"
                : "configured",
            version: accountVersion(raw, id),
            models: [...available]
              .sort()
              .map((id) => ({ id, enabled: enabled.has(id) })),
          };
        }),
      services: (services?.services ?? []).flatMap((s) => {
        const adapter = raw.auth_adapters.find((a) => a.id === s.auth_adapter);
        return adapter
          ? [
              {
                id: s.id,
                label: serviceNames[s.id] ?? s.id,
                experimental: adapter.stability === "experimental",
              },
            ]
          : [];
      }),
      servicesUnavailable: !services,
    };
  }
  async apply(
    raw: unknown,
    signal: AbortSignal,
    assertActive: () => void,
  ): Promise<ModelSettingsResult> {
    const action = modelSettingsActionSchema.parse(raw);
    if (this.busy)
      throw new DomainError("conflict", "另一项模型设置正在处理，请稍后重试。");
    this.busy = true;
    const call = (path: string, method = "GET", body?: unknown) =>
      this.request(path, signal, assertActive, method, body);
    try {
      assertActive();
      signal.throwIfAborted();
      if (action.action === "response-annotations") {
        z.object({
          mode: z.literal(action.mode),
          scope: z.literal("new_executions"),
          persistent: z.literal(true),
        }).parse(
          await call("/api/admin/response-annotations", "PUT", {
            mode: action.mode,
            expected_mode: action.expectedMode,
          }),
        );
        assertActive();
        signal.throwIfAborted();
        return { kind: "saved" };
      }
      if (
        action.action === "api-connection-read" ||
        action.action === "api-endpoint" ||
        action.action === "api-key"
      ) {
        const result = z
          .object({
            account_id: z.literal(action.accountId),
            base_url: z.string(),
            protocol: apiProtocolSchema,
            version: z.string(),
            key_editable: z.boolean(),
            key_unavailable_reason: z.string().nullable(),
            endpoint_accounts: z.array(z.string()),
            key_accounts: z.array(z.string()),
          })
          .parse(
            await call(
              `/api/admin/providers/accounts/${encodeURIComponent(action.accountId)}/connection`,
              action.action === "api-connection-read" ? "GET" : "PUT",
              action.action === "api-connection-read"
                ? undefined
                : action.action === "api-endpoint"
                  ? {
                      kind: "endpoint",
                      expected_version: action.expectedVersion,
                      base_url: safeEndpoint(action.baseUrl),
                    }
                  : {
                      kind: "credential",
                      expected_version: action.expectedVersion,
                      api_key: action.apiKey,
                    },
            ),
          );
        return {
          kind: "connection",
          connection: apiConnectionSettingsSchema.parse({
            accountId: result.account_id,
            baseUrl: safeEndpoint(result.base_url),
            protocol: result.protocol,
            version: result.version,
            keyEditable: result.key_editable,
            keyUnavailableReason: result.key_unavailable_reason,
            endpointAccounts: result.endpoint_accounts,
            keyAccounts: result.key_accounts,
          }),
        };
      }
      if (action.action === "agent-models") {
        const current = inferenceSchema.parse(await call("/api/admin/inference"));
        if (current.model !== action.expectedCurrent)
          throw new DomainError("conflict", "默认模型已被修改，请刷新后再选择。");
        const enabled = new Set(
          current.model_options?.map((option) => option.id) ?? current.models,
        );
        const models = [...new Set(action.models)].filter((id) => id !== current.model);
        if (models.some((id) => !enabled.has(id) && !action.expectedModels.includes(id)))
          throw new DomainError("invalid", "此模型当前不可用，请刷新模型列表。");
        z.object({
          kind: z.literal("evaluation_model_policy"),
          id: z.literal("evaluation-model-policy"),
          restart_required: z.literal(false),
        }).parse(
          await call("/api/admin/evaluation-model-policy", "PUT", {
            primary_model: current.model,
            allowed_evaluation_models: models,
            expected_policy: {
              primary_model: current.model,
              allowed_evaluation_models: action.expectedModels,
            },
          }),
        );
        return { kind: "saved" };
      }
      if (action.action === "default") {
        const current = inferenceSchema.parse(
          await call("/api/admin/inference"),
        );
        if (current.model === action.model) {
          if (current.model) this.onDefaultModelObserved?.(current.model);
          return { kind: "saved" };
        }
        if (current.model !== action.expectedCurrent)
          throw new DomainError(
            "conflict",
            "默认模型已被修改，请刷新后再选择。",
          );
        const option = (
          current.model_options ??
          current.models.map((id) => ({ id, label: id }))
        ).find((m) => m.id === action.model);
        if (!option)
          throw new DomainError(
            "invalid",
            "此模型当前不可用，请刷新模型列表。",
          );
        const levels = current.model_options?.find(
          (m) => m.id === action.model,
        )?.supported_reasoning_efforts;
        const parsedCurrent = reasoningEffortSchema.safeParse(
          current.reasoning_effort,
        );
        const reasoningPatch =
          current.reasoning_effort &&
          levels &&
          !levels.some((level) => level === current.reasoning_effort)
            ? {
                reasoning_effort:
                  resolveReasoningEffort(
                    levels,
                    parsedCurrent.success ? parsedCurrent.data : undefined,
                  ) ?? "",
              }
            : {};
        await call("/api/admin/inference", "PUT", {
          model: action.model,
          ...reasoningPatch,
        });
        this.onDefaultModelObserved?.(action.model);
        return { kind: "saved" };
      }
      if (action.action === "default-reasoning") {
        const current = inferenceSchema.parse(
          await call("/api/admin/inference"),
        );
        if (current.model !== action.expectedCurrentModel) {
          throw new DomainError(
            "conflict",
            "默认模型已被修改，请刷新后再选择。",
          );
        }
        const parsedCurrent = reasoningEffortSchema.safeParse(
          current.reasoning_effort,
        );
        const observed = parsedCurrent.success ? parsedCurrent.data : null;
        if (observed !== action.expectedReasoningEffort) {
          throw new DomainError(
            "conflict",
            "默认思考强度已被修改，请刷新后再选择。",
          );
        }
        const levels = reasoningLevels(
          {
            current: current.model,
            options:
              current.model_options ??
              current.models.map((id) => ({ id, label: id })),
            reasoning: {
              current: observed,
              levels: reasoningEffortSchema.options,
            },
          },
          current.model,
        );
        if (!levels.includes(action.reasoningEffort)) {
          throw new DomainError(
            "invalid",
            "当前默认模型不支持该思考强度，请刷新模型列表。",
          );
        }
        if (observed === action.reasoningEffort) {
          return { kind: "saved" };
        }
        await call("/api/admin/inference", "PUT", {
          model: current.model,
          reasoning_effort: action.reasoningEffort,
        });
        return { kind: "saved" };
      }
      if (action.action === "discover" || action.action === "connect-api") {
        const baseUrl = safeEndpoint(action.baseUrl);
        if (action.action === "discover") {
          const result = z.object({ models: z.array(z.string()) }).parse(
            await call("/api/admin/providers/discover-models", "POST", {
              protocol: action.protocol,
              base_url: baseUrl,
              api_key: action.apiKey,
            }),
          );
          return {
            kind: "discovered",
            models: [...new Set(result.models)].sort(),
          };
        }
        // Stable IDs make an uncertain retry an upsert, never another account.
        // Each submission owns an isolated provider/route, preserving all others.
        const provider = `desktop-${action.requestId}`,
          account = `${provider}-account`,
          route = `${provider}-model`;
        const credential = `${provider}-key`,
          name = `MORPHZ_API_${action.requestId.replaceAll("-", "_").toUpperCase()}`;
        // Desktop's existing configuration explicitly uses its private Host
        // env store. A hosted cell instead owns its credential storage; never
        // guess a fallback backend there after an unsuccessful metadata read.
        let secretBackend = "morphz_env_file";
        if (this.cloudOwnerEnabled()) {
          const configuration = this.configuration();
          const backend = z.object({
            default_value_backend: z.string().trim().min(1),
          }).safeParse(await call("/api/admin/secrets?collection=backends&limit=1"));
          if (configuration !== this.configuration() || !this.cloudOwnerEnabled())
            throw new DomainError("conflict", "连接已更新，请重新打开模型设置。");
          if (!backend.success)
            throw new DomainError("invalid", "未能确认运行服务的凭据存储，请刷新设置后重试。");
          secretBackend = backend.data.default_value_backend;
        }
        await call("/api/admin/providers/setup", "PUT", {
          provider_id: provider,
          provider: {
            adapter: action.protocol.startsWith("openai-")
              ? "openai-compatible"
              : "protocol-compatible",
            protocol: action.protocol,
            base_url: baseUrl,
            accounts: [account],
            models: { [action.model]: {} },
            headers: {},
            env_headers: {},
          },
          account_id: account,
          account: {
            auth_adapter: "credential",
            credential_ref: credential,
            secret_backend: secretBackend,
            provider,
            label: action.label,
            enabled: true,
          },
          credential_id: credential,
          credential: { source: "env", name, service: null, command: [] },
          managed_secret: {
            name,
            value: action.apiKey,
            scope_kind: "runtime",
            value_backend: secretBackend,
          },
          route_id: route,
          route: {
            display_alias: `${action.model} · ${action.label}`,
            aliases: [`${action.model} · ${action.label}`],
            candidates: [
              {
                provider,
                model: action.model,
                priority: 0,
                account,
                capabilities: [],
              },
            ],
            affinity: "context",
            selection: "available-least-recently-used",
            fallback: false,
          },
        });
        return { kind: "saved", accountId: account };
      }
      if (
        action.action === "account-delete" ||
        action.action === "account-refresh" ||
        action.action === "account-models"
      ) {
        const snapshot = providersSchema.parse(
          await call("/api/admin/providers"),
        );
        const account = snapshot.auth_accounts[action.accountId];
        if (action.action === "account-delete") {
          // Absence is the idempotent desired state after an uncertain reply.
          // Never replay another account's operation or infer success from an
          // optimistic renderer update. The Runtime owns catalog cleanup.
          if (!account) return { kind: "removed", accountId: action.accountId };
          if (
            action.expectedVersion !==
            accountVersion(snapshot, action.accountId)
          )
            throw new DomainError(
              "conflict",
              "账号配置已更新，请刷新设置后重新确认删除。",
            );
          const receipt = z
            .object({
              kind: z.literal("auth_account"),
              id: z.literal(action.accountId),
              restart_required: z.literal(false),
            })
            .safeParse(
              await call(
                `/api/admin/providers/accounts/${encodeURIComponent(action.accountId)}`,
                "DELETE",
              ),
            );
          if (!receipt.success)
            throw new DomainError(
              "invalid",
              "运行服务未确认账号删除，请刷新设置后检查。",
            );
          this.discoveredProfiles.delete(action.accountId);
          return { kind: "removed", accountId: action.accountId };
        }
        if (!account)
          throw new DomainError("not_found", "账号已不存在，请刷新。");
        const path = `/api/admin/providers/accounts/${encodeURIComponent(action.accountId)}`;
        if (action.action === "account-refresh") {
          const diagnostic = z
            .object({
              catalog_error: z.string().nullish(),
              health_verified: z.boolean().optional(),
              discovered_model_profiles: z.record(z.string(), profile).optional(),
            })
            .parse(await call(path + "/refresh-models", "POST", {}));
          if (diagnostic.catalog_error)
            throw new DomainError(
              "invalid",
              "未能读取服务商的模型列表，原有配置已保留。请稍后重试。",
            );
          if (diagnostic.discovered_model_profiles) {
            this.discoveredProfiles.set(
              action.accountId,
              diagnostic.discovered_model_profiles,
            );
          }
          return {
            kind: "saved",
            accountId: action.accountId,
            ...(diagnostic.health_verified === false
              ? { warning: "模型列表已更新，但测试调用未通过。配置已保留。" }
              : {}),
          };
        } else {
          if (
            action.expectedVersion !==
            accountVersion(snapshot, action.accountId)
          )
            throw new DomainError(
              "conflict",
              "账号模型已更新，请刷新后重新选择。",
            );
          const profiles =
            snapshot.provider_instances[account.config.provider ?? ""]
              ?.models ?? {};
          const discovered = this.discoveredProfiles.get(action.accountId) ?? {};
          const allowed = new Set([
            ...Object.keys(profiles),
            ...snapshot.discovered_models
              .filter((m) => m.auth_account_id === action.accountId)
              .map((m) => m.physical_model),
          ]);
          if (action.models.some((m) => !allowed.has(m)))
            throw new DomainError("invalid", "请选择此账号已发现的模型。");
          await call(path + "/models", "PUT", {
            models: [...new Set(action.models)].map((id) => ({
              ...discovered[id],
              ...profiles[id],
              id,
              alias:
                Object.values(snapshot.model_routes).find((r) =>
                  r.candidates.some(
                    (c) => c.model === id && c.account === action.accountId,
                  ),
                )?.display_alias ?? undefined,
            })),
          });
        }
        return { kind: "saved", accountId: action.accountId };
      }
      if (action.action === "oauth-start") {
        const services = servicesSchema.parse(
          await call("/api/admin/providers/oauth/services"),
        );
        if (!services.services.some((s) => s.id === action.service))
          throw new DomainError(
            "invalid",
            "此账号登录方式当前不可用，请刷新。",
          );
        const oauthService =
          this.cloudOwnerEnabled() && action.service === "codex"
            ? "codex-device"
            : action.service;
        const challenge = z
          .object({
            login_id: z.string(),
            account_id: z.string(),
            authorization_url: z.string().nullish(),
            verification_uri_complete: z.string().nullish(),
            verification_uri: z.string().nullish(),
            user_code: z.string().nullish(),
            expires_at: z.string(),
            poll_interval_secs: z.number().nullish(),
            flow: z.string(),
            callback_mode: z.string().nullish(),
          })
          .parse(
            await call("/api/admin/providers/oauth/start", "POST", {
              service: oauthService,
            }),
          );
        this.logins.add(challenge.login_id);
        const url =
          challenge.authorization_url ||
          challenge.verification_uri_complete ||
          challenge.verification_uri ||
          "";
        if (
          !url ||
          new URL(url).protocol !== "https:" ||
          new URL(url).username ||
          new URL(url).password
        )
          throw new DomainError(
            "invalid",
            "登录服务没有返回安全的授权地址，请重试。",
          );
        return {
          kind: "login",
          login: {
            loginId: challenge.login_id,
            accountId: challenge.account_id,
            url,
            userCode: challenge.user_code ?? undefined,
            expiresAt: challenge.expires_at,
            pollSeconds: Math.max(2, challenge.poll_interval_secs ?? 3),
            manualResponse:
              challenge.flow === "authorization_code_pkce" &&
              challenge.callback_mode !== "runtime",
          },
        };
      }
      if (!this.logins.has(action.loginId))
        throw new DomainError("forbidden", "登录已失效，请重新连接账号。");
      const path = `/api/admin/providers/oauth/${encodeURIComponent(action.loginId)}/continue`;
      if (action.action === "oauth-cancel") {
        await call(path, "DELETE");
        this.logins.delete(action.loginId);
        return { kind: "cancelled" };
      }
      const progress = z
        .discriminatedUnion("status", [
          z.object({
            status: z.literal("pending"),
            retry_after_secs: z.number(),
          }),
          z.object({
            status: z.literal("complete"),
            account: z.object({ account_id: z.string() }),
          }),
        ])
        .parse(
          await call(
            path,
            "POST",
            action.action === "oauth-complete"
              ? { kind: "authorization_response", response: action.response }
              : { kind: "poll" },
          ),
        );
      if (progress.status === "pending")
        return {
          kind: "pending",
          retrySeconds: Math.max(2, progress.retry_after_secs),
        };
      this.logins.delete(action.loginId);
      return { kind: "saved", accountId: progress.account.account_id };
    } finally {
      this.busy = false;
    }
  }
}
