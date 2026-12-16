import { createHash, randomBytes } from "node:crypto";

export type PkcePair = Readonly<{
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}>;

export type OAuthAuthorizeUrlInput = Readonly<{
  authorizeEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope?: string;
  extraParams?: Readonly<Record<string, string>>;
  allowLoopbackHttp?: boolean;
}>;

export type OAuthCodeExchangeInput = Readonly<{
  tokenEndpoint: string;
  clientId: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
  fetchFn?: typeof fetch;
  allowLoopbackHttp?: boolean;
  timeoutMs?: number;
}>;

export type OAuthTokenResult = Readonly<{
  accessToken: string;
  tokenType: string;
  expiresIn?: number;
  refreshToken?: string;
  scope?: string;
  raw: Readonly<Record<string, unknown>>;
}>;

function toBase64Url(input: Buffer): string {
  return input
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "[::1]" ||
    normalized === "::1"
  );
}

function assertSafeEndpointUrl(
  rawUrl: string,
  label: string,
  allowLoopbackHttp = false,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label} 不是合法的 URL。`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} 不允许包含内嵌凭据。`);
  }
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (
    allowLoopbackHttp &&
    parsed.protocol === "http:" &&
    isLoopbackHost(parsed.hostname)
  ) {
    return parsed;
  }
  throw new Error(`${label} 必须使用 HTTPS（或明确授权的本机回环地址）。`);
}

function assertNonEmptyField(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`${label} 格式无效。`);
  }
  return trimmed;
}

/** Generate RFC 7636 PKCE verifier and S256 challenge pair. */
export function generatePkcePair(): PkcePair {
  const codeVerifier = toBase64Url(randomBytes(32));
  const codeChallenge = toBase64Url(
    createHash("sha256").update(codeVerifier, "ascii").digest(),
  );
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
  };
}

/** Construct an OAuth2 authorization URL with S256 PKCE parameters. */
export function buildOAuthAuthorizeUrl(input: OAuthAuthorizeUrlInput): string {
  const endpoint = assertSafeEndpointUrl(
    input.authorizeEndpoint,
    "authorizeEndpoint",
    input.allowLoopbackHttp,
  );
  const redirect = assertSafeEndpointUrl(
    input.redirectUri,
    "redirectUri",
    true,
  );
  const clientId = assertNonEmptyField(input.clientId, "clientId");
  const state = assertNonEmptyField(input.state, "state");
  const codeChallenge = assertNonEmptyField(
    input.codeChallenge,
    "codeChallenge",
  );

  endpoint.searchParams.set("response_type", "code");
  endpoint.searchParams.set("client_id", clientId);
  endpoint.searchParams.set("redirect_uri", redirect.toString());
  endpoint.searchParams.set("state", state);
  endpoint.searchParams.set("code_challenge", codeChallenge);
  endpoint.searchParams.set("code_challenge_method", "S256");
  if (input.scope?.trim()) {
    endpoint.searchParams.set("scope", input.scope.trim());
  }
  if (input.extraParams) {
    for (const [k, v] of Object.entries(input.extraParams)) {
      if (
        k === "response_type" ||
        k === "client_id" ||
        k === "redirect_uri" ||
        k === "state" ||
        k === "code_challenge" ||
        k === "code_challenge_method"
      ) {
        continue;
      }
      endpoint.searchParams.set(k, v);
    }
  }
  return endpoint.toString();
}

/** Exchange an authorization code + PKCE verifier for OAuth2 tokens without client_secret. */
export async function exchangeOAuthCode(
  input: OAuthCodeExchangeInput,
): Promise<OAuthTokenResult> {
  const endpoint = assertSafeEndpointUrl(
    input.tokenEndpoint,
    "tokenEndpoint",
    input.allowLoopbackHttp,
  );
  const redirect = assertSafeEndpointUrl(
    input.redirectUri,
    "redirectUri",
    true,
  );
  const clientId = assertNonEmptyField(input.clientId, "clientId");
  const code = assertNonEmptyField(input.code, "code");
  const codeVerifier = assertNonEmptyField(input.codeVerifier, "codeVerifier");

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirect.toString(),
    client_id: clientId,
    code_verifier: codeVerifier,
  });

  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? 15_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl = input.fetchFn ?? fetch;

  try {
    const response = await fetchImpl(endpoint.toString(), {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: body.toString(),
      redirect: "error",
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`OAuth token 端点返回了非 JSON 响应 (HTTP ${response.status})。`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("OAuth token 响应格式无效。");
    }
    const record = parsed as Record<string, unknown>;
    if (!response.ok) {
      const errCode =
        typeof record.error === "string" ? record.error : `http_${response.status}`;
      throw new Error(`OAuth token 交换失败 (${errCode})。`);
    }
    if (
      typeof record.access_token !== "string" ||
      record.access_token.length === 0
    ) {
      throw new Error("OAuth token 响应缺少 access_token。");
    }
    return {
      accessToken: record.access_token,
      tokenType:
        typeof record.token_type === "string" && record.token_type
          ? record.token_type
          : "Bearer",
      ...(typeof record.expires_in === "number"
        ? { expiresIn: record.expires_in }
        : {}),
      ...(typeof record.refresh_token === "string"
        ? { refreshToken: record.refresh_token }
        : {}),
      ...(typeof record.scope === "string" ? { scope: record.scope } : {}),
      raw: record,
    };
  } finally {
    clearTimeout(timer);
  }
}
