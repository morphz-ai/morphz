import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  buildOAuthAuthorizeUrl,
  exchangeOAuthCode,
  generatePkcePair,
  type OAuthTokenResult,
} from "./cognitive-app-oauth.js";

const SESSION_TTL_MS = 3 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 16;

type ActiveOAuthSession = {
  readonly sessionId: string;
  readonly appId: string;
  readonly ownerKey: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly allowLoopbackHttp: boolean;
  readonly expiresAtMs: number;
  readonly expiresAt: string;
  capturedCode: string | null;
  server: Server | null;
  timer: ReturnType<typeof setTimeout>;
};

export type StartOAuthSessionInput = Readonly<{
  appId: string;
  ownerKey: string;
  authorizeEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  scope?: string;
  allowLoopbackHttp?: boolean;
}>;

export type StartedOAuthSession = Readonly<{
  sessionId: string;
  authorizeUrl: string;
  redirectUri: string;
  expiresAt: string;
}>;

export type CompleteOAuthSessionInput = Readonly<{
  sessionId: string;
  appId: string;
  ownerKey: string;
  callbackInput?: string;
  fetchFn?: typeof fetch;
}>;

export type CompletedOAuthConnection = Readonly<{
  appId: string;
  clientId: string;
  tokenType: string;
  scope: string | null;
  expiresIn: number | null;
  connectedAt: string;
}>;

function cleanupSession(
  sessions: Map<string, ActiveOAuthSession>,
  sessionId: string,
) {
  const existing = sessions.get(sessionId);
  if (!existing) return;
  sessions.delete(sessionId);
  clearTimeout(existing.timer);
  const srv = existing.server;
  existing.server = null;
  if (srv) {
    try {
      srv.closeAllConnections?.();
      srv.close();
    } catch {
      /* ignore close errors */
    }
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function parseCallbackCode(rawInput: string, expectedState: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) throw new Error("请完成浏览器授权或粘贴回调链接。");
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error("回调链接格式无效。");
    }
    const err = url.searchParams.get("error");
    if (err) {
      throw new Error(`授权未通过：${err}`);
    }
    const state = url.searchParams.get("state");
    if (state !== expectedState) {
      throw new Error("授权状态校验失败，请重新发起授权。");
    }
    const code = url.searchParams.get("code")?.trim();
    if (!code) {
      throw new Error("回调链接中缺少授权码。");
    }
    return code;
  }
  return trimmed;
}

/** In-memory manager for short-lived OAuth2 PKCE host flows with local loopback capture. */
export class OAuthSessionManager {
  private readonly sessions = new Map<string, ActiveOAuthSession>();

  private pruneExpired() {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAtMs <= now) {
        cleanupSession(this.sessions, id);
      }
    }
  }

  async start(input: StartOAuthSessionInput): Promise<StartedOAuthSession> {
    this.pruneExpired();
    if (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest) cleanupSession(this.sessions, oldest);
    }

    const sessionId = `oauth_${randomUUID()}`;
    const state = randomBytes(24).toString("base64url");
    const pkce = generatePkcePair();
    const expiresAtMs = Date.now() + SESSION_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();

    const server = createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        if (reqUrl.pathname !== "/callback") {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Not Found");
          return;
        }
        const err = reqUrl.searchParams.get("error");
        const reqState = reqUrl.searchParams.get("state");
        const code = reqUrl.searchParams.get("code");
        const active = this.sessions.get(sessionId);
        if (!active || err || reqState !== state || !code) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end(
            `<!doctype html><meta charset="utf-8"><title>授权失败</title><body style="font-family:-apple-system,sans-serif;padding:32px;"><h3>授权未完成</h3><p>${escapeHtml(err ?? "状态无效或缺少授权码，请返回 Morphz 重试。")}</p></body>`,
          );
          return;
        }
        active.capturedCode = code;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><meta charset="utf-8"><title>授权已完成</title><body style="font-family:-apple-system,sans-serif;padding:32px;"><h3>授权已完成</h3><p>可以关闭此页面并返回 Morphz 完成连接。</p></body>`,
        );
        const srv = active.server;
        active.server = null;
        if (srv) {
          srv.closeAllConnections?.();
          srv.close();
        }
      } catch {
        res.writeHead(400);
        res.end();
      }
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => resolveListen());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("无法启动本机授权回调端口。");
    }
    const redirectUri = `http://127.0.0.1:${addr.port}/callback`;

    let authorizeUrl: string;
    try {
      authorizeUrl = buildOAuthAuthorizeUrl({
        authorizeEndpoint: input.authorizeEndpoint,
        clientId: input.clientId,
        redirectUri,
        state,
        codeChallenge: pkce.codeChallenge,
        scope: input.scope,
        allowLoopbackHttp: input.allowLoopbackHttp,
      });
    } catch (err) {
      server.close();
      throw err;
    }

    const timer = setTimeout(() => {
      cleanupSession(this.sessions, sessionId);
    }, SESSION_TTL_MS);
    timer.unref?.();

    this.sessions.set(sessionId, {
      sessionId,
      appId: input.appId,
      ownerKey: input.ownerKey,
      clientId: input.clientId,
      tokenEndpoint: input.tokenEndpoint,
      redirectUri,
      state,
      codeVerifier: pkce.codeVerifier,
      allowLoopbackHttp: Boolean(input.allowLoopbackHttp),
      expiresAtMs,
      expiresAt,
      capturedCode: null,
      server,
      timer,
    });

    return {
      sessionId,
      authorizeUrl,
      redirectUri,
      expiresAt,
    };
  }

  async complete(
    input: CompleteOAuthSessionInput,
  ): Promise<{ summary: CompletedOAuthConnection; token: OAuthTokenResult }> {
    this.pruneExpired();
    const session = this.sessions.get(input.sessionId);
    if (
      !session ||
      session.appId !== input.appId ||
      session.ownerKey !== input.ownerKey
    ) {
      throw new Error("授权会话不存在或已过期，请重新发起授权。");
    }

    const code = input.callbackInput?.trim()
      ? parseCallbackCode(input.callbackInput, session.state)
      : session.capturedCode;
    if (!code) {
      throw new Error("尚未收到浏览器授权回调，请先在浏览器确认授权或粘贴回调链接。");
    }

    cleanupSession(this.sessions, session.sessionId);

    const token = await exchangeOAuthCode({
      tokenEndpoint: session.tokenEndpoint,
      clientId: session.clientId,
      redirectUri: session.redirectUri,
      code,
      codeVerifier: session.codeVerifier,
      allowLoopbackHttp: session.allowLoopbackHttp,
      fetchFn: input.fetchFn,
    });

    return {
      summary: {
        appId: session.appId,
        clientId: session.clientId,
        tokenType: token.tokenType,
        scope: token.scope ?? null,
        expiresIn: token.expiresIn ?? null,
        connectedAt: new Date().toISOString(),
      },
      token,
    };
  }

  closeAll() {
    for (const id of [...this.sessions.keys()]) {
      cleanupSession(this.sessions, id);
    }
  }
}
