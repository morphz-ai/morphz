import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const { CloudSessionManager } = require("../apps/desktop/cloud-session.cjs");

// Keep login and reload in the same validity window as the dated fixtures.
// Expiry and cooldown tests advance their own clocks.
const sessionNow = () => Date.parse("2026-12-23T00:00:00Z");

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) =>
      Buffer.from("enc:" + Buffer.from(text, "utf8").toString("base64"), "utf8"),
    decryptString: (buf: Buffer) => {
      const raw = buf.toString("utf8");
      assert.ok(raw.startsWith("enc:"));
      return Buffer.from(raw.slice(4), "base64").toString("utf8");
    },
  };
}

test("CloudSessionManager 完成 OAuth 轮询、加密持久化、严格同源 Bearer 注入并支持退出恢复", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-desktop-cloud-session-"));
  try {
    const userDataDir = join(root, "userData");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });

    const openedUrls: string[] = [];
    const fetchCalls: Array<{
      url: string;
      method: string;
      headers: Headers;
      body: string;
    }> = [];
    let pollCount = 0;
    let accountInviteRequired = true;

    const fakeFetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? init.body : "";
      fetchCalls.push({ url, method: init.method ?? "GET", headers, body });

      if (url === "https://morphz.ai/auth/desktop/start") {
        assert.deepEqual(JSON.parse(body), { label: "morphz-desktop" });
        return Response.json({
          authorize_url: "https://morphz.ai/auth/login?desktop_state=s1",
          state: "s1",
          poll_secret: "secret-1",
          user_code: "ABCD-1234",
          expires_in_seconds: 300,
          poll_interval_seconds: 1,
        });
      }
      if (url === "https://morphz.ai/auth/desktop/poll") {
        pollCount++;
        if (pollCount === 1) {
          return Response.json({ status: "pending" });
        }
        return Response.json({
          status: "complete",
          token: "desktop-secret-token-xyz",
          expiresAt: "2026-12-31T00:00:00.000Z",
          user: { githubLogin: "octocat", githubId: 42 },
          inviteRequired: accountInviteRequired,
        });
      }
      if (url === "https://morphz.ai/api/cloud/account") {
        assert.equal(
          headers.get("authorization"),
          "Bearer desktop-secret-token-xyz",
        );
        return Response.json({
          user: { githubLogin: "octocat", githubId: 42 },
          inviteRequired: accountInviteRequired,
          workspaceOrigin: "https://morphz.ai",
          workspaceAgentId: "u-42",
          edgeGatewayUrl: "https://morphz.cloud/edge",
        });
      }
      if (url === "https://morphz.ai/v1/me/invites/redeem") {
        assert.equal(
          headers.get("authorization"),
          "Bearer desktop-secret-token-xyz",
        );
        assert.deepEqual(JSON.parse(body), { code: "MZ-TEST-CODE" });
        accountInviteRequired = false;
        return Response.json({ ok: true });
      }
      if (url === "https://morphz.ai/auth/logout") {
        assert.equal(
          headers.get("authorization"),
          "Bearer desktop-secret-token-xyz",
        );
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    };

    const safeStorage = createFakeSafeStorage();
    let completedCount = 0;
    const manager = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage,
      fetch: fakeFetch,
      openExternal: async (url: string) => {
        openedUrls.push(url);
      },
      delay: async () => {},
      onLoginCompleted: async () => {
        completedCount++;
      },
    });

    await manager.startLogin();
    assert.deepEqual(openedUrls, [
      "https://morphz.ai/auth/login?desktop_state=s1",
    ]);

    for (let i = 0; i < 20 && !manager.getState().hasSession; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const signedIn = manager.getState();
    assert.equal(signedIn.hasSession, true);
    assert.equal(signedIn.account?.githubLogin, "octocat");
    assert.equal(signedIn.account?.inviteRequired, true);
    assert.equal(completedCount, 1);

    // Token must not appear in plaintext on disk or in serialized state.
    assert.equal(
      JSON.stringify(signedIn).includes("desktop-secret-token-xyz"),
      false,
    );
    const configPath = join(userDataDir, "desktop-cloud.json");
    const diskText = readFileSync(configPath, "utf8");
    assert.equal(diskText.includes("desktop-secret-token-xyz"), false);
    assert.equal(statSync(configPath).mode & 0o077, 0);

    // Redeem invite and switch mode.
    const activated = await manager.redeemInvite("  MZ-TEST-CODE ");
    assert.equal(activated.account?.inviteRequired, false);
    manager.setMode("cloud");
    assert.equal(manager.shouldBootCloud(), true);

    // Strict origin-scoped Bearer injection: morphz.ai gets Bearer; morphz.cloud and third-party do NOT.
    const authedFetch = manager.createAuthedFetch();
    await authedFetch("https://morphz.ai/api/platform/bootstrap", {
      headers: { "X-Morphz-Token": "csrf-1" },
    });
    const cloudCall = fetchCalls.at(-1)!;
    assert.equal(
      cloudCall.headers.get("authorization"),
      "Bearer desktop-secret-token-xyz",
    );
    assert.equal(cloudCall.headers.get("x-morphz-token"), "csrf-1");

    await authedFetch("https://morphz.cloud/edge/releases/test");
    const cloudApiCall = fetchCalls.at(-1)!;
    assert.equal(cloudApiCall.headers.get("authorization"), null);

    await authedFetch("https://evil.example/steal");
    const thirdPartyCall = fetchCalls.at(-1)!;
    assert.equal(thirdPartyCall.headers.get("authorization"), null);

    // Reloading a new CloudSessionManager restores token and cloud mode.
    const reloaded = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage,
      fetch: fakeFetch,
    });
    assert.equal(reloaded.shouldBootCloud(), true);
    assert.equal(reloaded.getToken(), "desktop-secret-token-xyz");
    assert.equal(reloaded.getState().mode, "cloud");

    // Logout clears token, resets mode to local, and revokes remotely.
    const afterLogout = await reloaded.logout();
    assert.equal(afterLogout.hasSession, false);
    assert.equal(afterLogout.mode, "local");
    assert.equal(reloaded.getToken(), null);
    assert.ok(
      fetchCalls.some((c) => c.url === "https://morphz.ai/auth/logout"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudSessionManager 取消登录会立即中止轮询并清除 loginFlow", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-desktop-cloud-cancel-"));
  try {
    const userDataDir = join(root, "userData");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    let pollCalls = 0;
    const manager = new CloudSessionManager({
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage: createFakeSafeStorage(),
      fetch: async (url: string) => {
        if (url === "https://morphz.ai/auth/desktop/start") {
          return Response.json({
            authorize_url: "https://morphz.ai/auth/login?desktop_state=s2",
            state: "s2",
            poll_secret: "secret-2",
            user_code: "WXYZ-5678",
            expires_in_seconds: 300,
            poll_interval_seconds: 5,
          });
        }
        pollCalls++;
        return Response.json({ status: "pending" });
      },
    });

    await manager.startLogin();
    assert.equal(manager.getState().loginFlow?.userCode, "WXYZ-5678");
    const next = manager.cancelLogin();
    assert.equal(next.loginFlow, null);
    assert.equal(pollCalls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudSessionManager 自动迁移旧版 cloud.morphz.ai / my.morphz.ai 配置并保留加密凭据与边缘设置", () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-desktop-cloud-migrate-"));
  try {
    const userDataDir = join(root, "userData");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    const safeStorage = createFakeSafeStorage();
    const encryptedToken = Buffer.from(
      safeStorage.encryptString("legacy-desktop-tok-123"),
    ).toString("base64");
    const configPath = join(userDataDir, "desktop-cloud.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        schemaVersion: 1,
        mode: "cloud",
        cloudApiOrigin: "https://cloud.morphz.ai",
        workspaceOrigin: "https://my.morphz.ai",
        tokenStorage: "safeStorage",
        encryptedToken,
        expiresAt: "2026-12-31T00:00:00.000Z",
        account: {
          githubLogin: "octocat",
          githubId: 42,
          inviteRequired: false,
          workspaceAgentId: "u-42",
        },
        edge: {
          enabled: true,
          workspaceDir: join(root, "custom-workspace"),
          lockWorkspace: true,
          credentialPath: join(root, "edge-cred.json"),
        },
      }),
      { mode: 0o600 },
    );

    const manager = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage,
    });
    const state = manager.getState();
    assert.equal(state.cloudApiOrigin, "https://morphz.cloud");
    assert.equal(state.workspaceOrigin, "https://morphz.ai");
    assert.equal(state.mode, "cloud");
    assert.equal(manager.shouldBootCloud(), true);
    assert.equal(manager.getToken(), "legacy-desktop-tok-123");
    assert.equal(state.account?.githubLogin, "octocat");
    assert.equal(state.edge.lockWorkspace, true);

    const persisted = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(persisted.cloudApiOrigin, "https://morphz.cloud");
    assert.equal(persisted.workspaceOrigin, "https://morphz.ai");
    assert.equal(persisted.mode, "cloud");
    assert.equal(persisted.tokenStorage, "safeStorage");
    assert.equal(persisted.encryptedToken, encryptedToken);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudSessionManager 对 401 自动触发冷却防抖的单飞刷新且仅在明确 401 时清除凭据", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-desktop-cloud-401-"));
  try {
    const userDataDir = join(root, "userData");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(userDataDir, "desktop-cloud.json"),
      JSON.stringify({
        schemaVersion: 1,
        mode: "cloud",
        cloudApiOrigin: "https://morphz.cloud",
        workspaceOrigin: "https://morphz.ai",
        tokenStorage: "plain",
        encryptedToken: "tok-valid",
        expiresAt: "2026-12-31T00:00:00.000Z",
        account: {
          githubLogin: "octocat",
          githubId: 42,
          inviteRequired: false,
          workspaceAgentId: "u-42",
        },
      }),
      { mode: 0o600 },
    );

    let nowMs = 1_796_800_000_000;
    let accountStatus = 502;
    let accountCalls = 0;

    const manager = new CloudSessionManager({
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage: { isEncryptionAvailable: () => false },
      now: () => nowMs,
      refreshCooldownMs: 5000,
      fetch: async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://morphz.ai/api/cloud/account") {
          accountCalls += 1;
          if (accountStatus === 401) {
            return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
          }
          return new Response("upstream bad gateway", { status: accountStatus });
        }
        return new Response("unauthorized", { status: 401 });
      },
    });

    const authedFetch = manager.createAuthedFetch();
    // Concurrent 401 responses trigger only ONE cooldown-debounced refresh; 502 keeps token!
    await Promise.all([
      authedFetch("https://morphz.ai/api/platform/boot"),
      authedFetch("https://morphz.ai/api/platform/projects"),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(accountCalls, 1);
    assert.equal(manager.getToken(), "tok-valid");

    // Within 5s cooldown, another 401 does NOT hammer /api/cloud/account
    await authedFetch("https://morphz.ai/api/platform/boot");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(accountCalls, 1);

    // After cooldown advances, explicit 401 from /api/cloud/account clears stale token
    nowMs += 6000;
    accountStatus = 401;
    await authedFetch("https://morphz.ai/api/platform/boot");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(accountCalls, 2);
    assert.equal(manager.getToken(), null);
    assert.equal(manager.getState().hasSession, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudSessionManager 拒绝加载过期 expiresAt 并在休眠唤醒时清理过期凭据", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-desktop-cloud-expired-"));
  try {
    const userDataDir = join(root, "userData");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    let nowMs = Date.parse("2026-12-10T00:00:00.000Z");

    writeFileSync(
      join(userDataDir, "desktop-cloud.json"),
      JSON.stringify({
        schemaVersion: 1,
        mode: "cloud",
        cloudApiOrigin: "https://morphz.cloud",
        workspaceOrigin: "https://morphz.ai",
        tokenStorage: "plain",
        encryptedToken: "tok-expired",
        expiresAt: "2026-12-09T23:59:00.000Z",
      }),
      { mode: 0o600 },
    );

    const expiredManager = new CloudSessionManager({
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage: { isEncryptionAvailable: () => false },
      now: () => nowMs,
    });
    assert.equal(expiredManager.shouldBootCloud(), false);
    assert.equal(expiredManager.getToken(), null);
    assert.equal(expiredManager.getState().mode, "local");
    assert.equal(expiredManager.consumeRestoreCloudOnLogin(), true);
    assert.equal(expiredManager.consumeRestoreCloudOnLogin(), false);
    assert.match(expiredManager.getState().error ?? "", /已过期/);

    // Future token becomes expired after wake time jump
    writeFileSync(
      join(userDataDir, "desktop-cloud.json"),
      JSON.stringify({
        schemaVersion: 1,
        mode: "cloud",
        cloudApiOrigin: "https://morphz.cloud",
        workspaceOrigin: "https://morphz.ai",
        tokenStorage: "plain",
        encryptedToken: "tok-sleep-expired",
        expiresAt: "2026-12-10T01:00:00.000Z",
      }),
      { mode: 0o600 },
    );
    const activeManager = new CloudSessionManager({
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage: { isEncryptionAvailable: () => false },
      now: () => nowMs,
    });
    assert.equal(activeManager.shouldBootCloud(), true);
    nowMs = Date.parse("2026-12-10T02:00:00.000Z");
    await activeManager.handleSystemResume();
    assert.equal(activeManager.getToken(), null);
    assert.equal(activeManager.shouldBootCloud(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudSessionManager 并发重新登录后，迟到的旧 401 /api/cloud/account 响应不会误清刚登录的新 token", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-desktop-cloud-race-"));
  try {
    const userDataDir = join(root, "userData");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(userDataDir, "desktop-cloud.json"),
      JSON.stringify({
        schemaVersion: 1,
        mode: "cloud",
        cloudApiOrigin: "https://morphz.cloud",
        workspaceOrigin: "https://morphz.ai",
        tokenStorage: "plain",
        encryptedToken: "old-token",
        expiresAt: "2026-12-31T00:00:00.000Z",
      }),
      { mode: 0o600 },
    );

    const requestTokens: (string | null)[] = [];
    let releaseOld401!: () => void;
    const old401Gate = new Promise<void>((resolve) => {
      releaseOld401 = resolve;
    });

    const manager = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage: { isEncryptionAvailable: () => false },
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://morphz.ai/api/cloud/account") {
          const auth = new Headers(init?.headers).get("authorization");
          requestTokens.push(auth);
          if (auth === "Bearer old-token") {
            await old401Gate;
            return new Response("expired", { status: 401 });
          }
          return Response.json({
            user: { githubLogin: "octocat", githubId: 42 },
            inviteRequired: false,
            workspaceAgentId: "u-42",
          });
        }
        return Response.json({});
      },
    });

    const staleRefresh = manager.refreshAccount();
    // Simulate a new login completing before the old 401 returns
    manager.token = "fresh-new-token";
    await manager.refreshAccount();
    assert.equal(manager.getToken(), "fresh-new-token");

    releaseOld401();
    await staleRefresh;
    assert.deepEqual(requestTokens, ["Bearer old-token", "Bearer fresh-new-token"]);
    assert.equal(manager.getToken(), "fresh-new-token");
    assert.equal(manager.getState().hasSession, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudSessionManager 支持多账号登录、去重、配置与 token 隔离、持久化恢复及单账号退出", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-desktop-cloud-multi-"));
  try {
    const userDataDir = join(root, "userData");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    const safeStorage = createFakeSafeStorage();

    let nextLoginStep = 1;
    const logoutTokens: string[] = [];
    const startBodies: Array<Record<string, unknown>> = [];
    const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const auth = new Headers(init?.headers).get("authorization");
      if (url === "https://morphz.ai/auth/desktop/start") {
        startBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        const step = nextLoginStep++;
        return Response.json({
          authorize_url: `https://morphz.ai/auth/login?desktop_state=s${step}`,
          state: `s${step}`,
          poll_secret: `secret-${step}`,
          user_code: `CODE-000${step}`,
          expires_in_seconds: 300,
          poll_interval_seconds: 1,
        });
      }
      if (url === "https://morphz.ai/auth/desktop/poll") {
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        if (parsed.state === "s1") {
          return Response.json({
            status: "complete",
            token: "tok-alpha-1",
            expiresAt: "2027-01-01T00:00:00.000Z",
            user: { githubLogin: "alpha", githubId: 101 },
            inviteRequired: false,
          });
        }
        if (parsed.state === "s2") {
          return Response.json({
            status: "complete",
            token: "tok-beta-1",
            expiresAt: "2027-01-01T00:00:00.000Z",
            user: { githubLogin: "beta", githubId: 202 },
            inviteRequired: false,
          });
        }
        return Response.json({
          status: "complete",
          token: "tok-alpha-2",
          expiresAt: "2027-06-01T00:00:00.000Z",
          user: { githubLogin: "alpha", githubId: 101 },
          inviteRequired: false,
        });
      }
      if (url === "https://morphz.ai/api/cloud/account") {
        if (auth === "Bearer tok-alpha-1" || auth === "Bearer tok-alpha-2") {
          return Response.json({
            user: { githubLogin: "alpha", githubId: 101 },
            inviteRequired: false,
            workspaceAgentId: "u-101",
          });
        }
        if (auth === "Bearer tok-beta-1") {
          return Response.json({
            user: { githubLogin: "beta", githubId: 202 },
            inviteRequired: false,
            workspaceAgentId: "u-202",
          });
        }
        return new Response("unauthorized", { status: 401 });
      }
      if (url === "https://morphz.ai/api/pinned-check") {
        return Response.json({ seenAuth: auth });
      }
      if (url === "https://morphz.ai/auth/logout") {
        if (auth) logoutTokens.push(auth);
        return Response.json({ ok: true });
      }
      return Response.json({});
    };

    const manager = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage,
      delay: async () => {},
      fetch: fakeFetch,
    });

    // 1. Login first account (alpha) & enter cloud mode + customize edge dir
    await manager.startLogin();
    for (let i = 0; i < 20 && manager.getState().accounts.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    manager.setMode("cloud");
    const alphaDir = join(root, "alpha-ws");
    manager.updateEdgeConfig({ workspaceDir: alphaDir, lockWorkspace: true }, null, "u-101");

    // 2. Login second account (beta) -> distinct account added, independent edge config
    await manager.startLogin();
    for (let i = 0; i < 20 && manager.getState().accounts.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const afterBeta = manager.getState();
    assert.equal(afterBeta.accounts.length, 2);
    assert.equal(afterBeta.activeAccountId, "u-202");
    assert.deepEqual(startBodies, [
      { label: "morphz-desktop" },
      { label: "morphz-desktop", prompt: "select_account" },
    ]);
    assert.equal(manager.getEdgeConfig("u-101").workspaceDir, alphaDir);
    assert.equal(manager.getEdgeConfig("u-101").lockWorkspace, true);
    assert.equal(manager.getEdgeConfig("u-202").lockWorkspace, false);

    // 3. Re-logging into alpha deduplicates instead of creating 3rd row, and preserves alpha edge config
    await manager.startLogin();
    for (let i = 0; i < 20 && manager.getToken("u-101") !== "tok-alpha-2"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(manager.getState().accounts.length, 2);
    assert.equal(manager.getEdgeConfig("u-101").workspaceDir, alphaDir);
    assert.equal(manager.getToken("u-101"), "tok-alpha-2");

    // 4. Pinned createAuthedFetch uses each account's token independently
    const fetchBeta = manager.createAuthedFetch(undefined, "u-202");
    const betaEcho = await (await fetchBeta("https://morphz.ai/api/pinned-check")).json();
    assert.equal(betaEcho.seenAuth, "Bearer tok-beta-1");

    // 5. Reload from disk restores schemaVersion 2 with both accounts & activeAccountId
    const reloaded = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage,
      fetch: fakeFetch,
    });
    const restored = reloaded.getState();
    assert.equal(restored.accounts.length, 2);
    assert.equal(restored.activeAccountId, "u-101");
    assert.equal(reloaded.getToken("u-101"), "tok-alpha-2");
    assert.equal(reloaded.getToken("u-202"), "tok-beta-1");

    // 6. Logging out inactive account (u-202) preserves active account (u-101) & cloud mode
    const afterInactiveLogout = await reloaded.logout("u-202");
    assert.equal(afterInactiveLogout.accounts.length, 1);
    assert.equal(afterInactiveLogout.activeAccountId, "u-101");
    assert.equal(afterInactiveLogout.mode, "cloud");
    assert.deepEqual(logoutTokens, ["Bearer tok-beta-1"]);

    // 7. Re-add/verify active logout safely resets mode to local without silently jumping
    await manager.logout("u-101");
    const afterActiveLogout = manager.getState();
    assert.equal(afterActiveLogout.mode, "local");
    assert.equal(afterActiveLogout.accounts.length, 1);
    assert.equal(afterActiveLogout.activeAccountId, "u-202");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudSessionManager 准确区分首次安装与老用户升级，持久化 welcomeCompleted 与 tourCompleted", () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-desktop-onboarding-state-"));
  try {
    const safeStorage = createFakeSafeStorage();

    // 1. 全新安装初始化：welcomeCompleted=false, tourCompleted=false
    const freshDir = join(root, "fresh");
    mkdirSync(freshDir, { recursive: true, mode: 0o700 });
    const freshManager = new CloudSessionManager({
      userDataDir: freshDir,
      homeDir: join(root, "home"),
      safeStorage,
      isFreshInstall: true,
    });
    assert.equal(freshManager.getState().welcomeCompleted, false);
    assert.equal(freshManager.getState().tourCompleted, false);
    assert.equal(freshManager.isWelcomePending(), true);

    // 2. 选择本地并完成引导后持久化，重启仍保持 true
    freshManager.completeWelcome("local");
    assert.equal(freshManager.getState().welcomeCompleted, true);
    assert.equal(freshManager.getState().tourCompleted, false);
    assert.equal(freshManager.isWelcomePending(), false);

    freshManager.setTourCompleted(true);
    assert.equal(freshManager.getState().tourCompleted, true);

    const freshReloaded = new CloudSessionManager({
      userDataDir: freshDir,
      homeDir: join(root, "home"),
      safeStorage,
      isFreshInstall: false,
    });
    assert.equal(freshReloaded.getState().welcomeCompleted, true);
    assert.equal(freshReloaded.getState().tourCompleted, true);

    // 3. 老用户升级（已有目录或旧版 desktop-cloud.json 缺省字段）默认均视为已完成，绝不打扰
    const legacyDir = join(root, "legacy");
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(legacyDir, "desktop-cloud.json"),
      JSON.stringify({ schemaVersion: 2, mode: "local", activeAccountId: null, accounts: [] }),
      { mode: 0o600 },
    );
    const legacyManager = new CloudSessionManager({
      userDataDir: legacyDir,
      homeDir: join(root, "home"),
      safeStorage,
      isFreshInstall: false,
    });
    assert.equal(legacyManager.getState().welcomeCompleted, true);
    assert.equal(legacyManager.getState().tourCompleted, true);
    assert.equal(legacyManager.isWelcomePending(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("main.cjs switches to the newly logged-in or invite-activated cloud account automatically even when currently in local mode", () => {
  const mainSource = readFileSync(resolve("apps/desktop/main.cjs"), "utf8");
  assert.match(
    mainSource,
    /cloudSession\.onLoginCompleted\s*=\s*async[\s\S]*if\s*\(\s*!lockedToRemoteCenter\s*&&\s*loggedInId\s*&&\s*!inviteRequired\s*\)\s*\{\s*await\s+activateMode\("cloud",\s*\{\s*reload:\s*true,\s*accountId:\s*loggedInId\s*\}\)/,
  );
  assert.match(
    mainSource,
    /ipcMain\.handle\("cloud:redeem-invite"[\s\S]*if\s*\(\s*!lockedToRemoteCenter\s*&&\s*resolvedId\s*&&\s*!resolvedEntry\?\.account\?\.inviteRequired\s*\)\s*\{[\s\S]*await\s+activateMode\("cloud",\s*\{\s*reload:\s*true,\s*accountId:\s*resolvedId\s*\}\)/,
  );
});

test("Desktop cloud navigation keeps local Host, channels, relay, and Runtime running in background; quit drains all", () => {
  const source = readFileSync(resolve("apps/desktop/main.cjs"), "utf8");
  const activate = source.slice(
    source.indexOf("const activateMode ="),
    source.indexOf("cloudSession.onLoginCompleted ="),
  );
  assert.match(activate, /application\.replace\(nextRemote\)/);
  assert.doesNotMatch(activate, /previousHost\.close\s*\(/);
  assert.doesNotMatch(activate, /host\s*=\s*null/);
  assert.doesNotMatch(activate, /localEdgeRelay\??\.stop\s*\(/);
  assert.doesNotMatch(activate, /managedRuntime[?.]+(?:stop|shutdown)\s*\(/);
  const cloudBoot = source.slice(
    source.indexOf("else if (cloudSession.shouldBootCloud())"),
    source.indexOf("application = createSwitchableConnection(initialTarget);"),
  );
  assert.match(cloudBoot, /existsSync\(join\(localDirectory,\s*"platform\.sqlite"\)\)/);
  assert.match(cloudBoot, /ensureLocalHost\(\{\s*waitForRuntime:\s*false\s*\}\)/);
  assert.match(source, /if\s*\(connection\?\.mode\s*===\s*"local"\)\s*host\?\.persistAuthentication\(\)/);
  assert.match(source, /\(\)\s*=>\s*\(connection\?\.mode\s*===\s*"local"\s*\?\s*host\s*:\s*null\)/);
  assert.match(source, /ipcMain\.handle\(\s*"directories:choose"[\s\S]*connection\?\.mode\s*!==\s*"local"\s*\|\|\s*!host/);
  assert.match(source, /ipcMain\.handle\("files:choose"[\s\S]*connection\?\.mode\s*!==\s*"local"\s*\|\|\s*!host/);
  assert.match(source, /ipcMain\.handle\("files:"\s*\+\s*action[\s\S]*connection\?\.mode\s*!==\s*"local"\s*\|\|\s*!host/);
  assert.match(
    source,
    /await\s+pendingLocalHost\?\.catch[\s\S]*activeTarget\s*!==\s*host\?\.connection[\s\S]*if\s*\(host\)\s*await\s+host\.close\(\);\s*await\s+managedRuntime\?\.shutdown\(\);/,
  );
});

test("CloudSessionManager 支持多 Agent 切换、持久化与 x-morphz-agent-id 请求头注入", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-desktop-multi-agent-"));
  try {
    const userDataDir = join(root, "userData");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    const safeStorage = createFakeSafeStorage();
    const seenAgentHeaders: Array<string | null> = [];
    let defaultAgentId = "u-418483";
    const agents = [
      { agentId: "u-418483", title: "默认云端助手", isDefault: true, status: "running" },
      { agentId: "ag_mbp", title: "Mac 工作助手", isDefault: false, status: "stopped" },
    ];

    const fakeFetch = async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (url === "https://morphz.ai/api/cloud/account") {
        return Response.json({
          user: { githubLogin: "shafreeck", githubId: 418483 },
          inviteRequired: false,
          workspaceAgentId: defaultAgentId,
          defaultAgentId,
          quota: { maxAgents: 2, activeAgents: agents.length },
        });
      }
      if (url === "https://morphz.ai/api/cloud/agents" && (init?.method ?? "GET") === "GET") {
        return Response.json({
          agents,
          defaultAgentId,
          quota: { maxAgents: 2, activeAgents: agents.length },
        });
      }
      if (url === "https://morphz.ai/api/cloud/agents/ag_mbp" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body || "{}"));
        if (body.setDefault) defaultAgentId = "ag_mbp";
        return Response.json({ ok: true, defaultAgentId });
      }
      if (url === "https://morphz.ai/api/cloud/agents/ag_mbp" && init?.method === "DELETE") {
        agents.splice(1, 1);
        defaultAgentId = "u-418483";
        return Response.json({ ok: true, defaultAgentId, quota: { maxAgents: 2, activeAgents: 1 } });
      }
      if (url === "https://morphz.ai/api/ping") {
        seenAgentHeaders.push(headers.get("x-morphz-agent-id"));
        return Response.json({ ok: true });
      }
      return Response.json({});
    };

    const manager = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage,
      fetch: fakeFetch,
    });
    manager._upsertLoggedInAccount({
      token: "tok-418483",
      expiresAt: "2028-01-01T00:00:00Z",
      account: {
        githubLogin: "shafreeck",
        githubId: 418483,
        inviteRequired: false,
        workspaceAgentId: "u-418483",
      },
    });
    manager.persisted.activeAccountId = "u-418483";
    manager._saveConfig();

    await manager.refreshAccount();
    assert.equal(manager.getActiveAgentId(), "u-418483");
    assert.equal(manager.getState().defaultAgentId, "u-418483");
    assert.equal(manager.getState().quota?.maxAgents, 2);

    const listed = await manager.listAgents();
    assert.equal(listed.agents.length, 2);

    manager.setActiveAgentId("ag_mbp");
    assert.equal(manager.getActiveAgentId(), "ag_mbp");
    assert.equal(manager.getAccount()?.workspaceAgentId, "ag_mbp");
    assert.equal(manager.getState().activeAccountId, "u-418483");

    // Account ID remains u-418483 across refreshAccount even when activeAgentId / defaultAgentId is ag_mbp
    await manager.updateAgent("ag_mbp", { setDefault: true });
    await manager.refreshAccount();
    assert.equal(manager.getState().accounts.length, 1);
    assert.equal(manager.getState().activeAccountId, "u-418483");
    assert.equal(manager.getActiveAgentId(), "ag_mbp");

    const authedFetch = manager.createAuthedFetch();
    await authedFetch("https://morphz.ai/api/ping");
    assert.deepEqual(seenAgentHeaders, ["ag_mbp"]);

    // Reload from disk preserves activeAgentId and defaultAgentId
    const reloaded = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage,
      fetch: fakeFetch,
    });
    assert.equal(reloaded.getActiveAgentId(), "ag_mbp");
    assert.equal(reloaded.getState().defaultAgentId, "ag_mbp");

    // Deleting currently active agent falls back to defaultAgentId
    await reloaded.deleteAgent("ag_mbp");
    assert.equal(reloaded.getActiveAgentId(), "u-418483");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudSessionManager 支持独立 Morphz 账户（无 githubId）、动态提供方发现、取消 403 处理与显式绑定/解绑", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-r2-"));
  const userDataDir = join(root, "userData");
  mkdirSync(userDataDir, { recursive: true });
  try {
    const safeStorage = createFakeSafeStorage();
    const acctId = "acct_0123456789abcdef01234567";
    const defaultAgentId = "a-0123456789abcdef";
    const opened: string[] = [];
    const seenAuth: string[] = [];
    const seenStartBodies: Array<Record<string, unknown>> = [];
    let pollShouldDeny = false;
    let providersStatus = 200;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/providers") {
        if (providersStatus !== 200) {
          return new Response("not found", { status: providersStatus });
        }
        return new Response(
          JSON.stringify({
            providers: [
              { id: "github", label: "GitHub" },
              { id: "google", label: "Google" },
              { id: "wechat_web", label: "微信" },
            ],
            emailOtpEnabled: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/auth/desktop/start") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenStartBodies.push(body);
        return new Response(
          JSON.stringify({
            authorize_url: "https://morphz.ai/auth/google?desktop_state=abc",
            state: "st-r2",
            poll_secret: "ps-r2",
            user_code: "ABCD-EFGH",
            expires_in_seconds: 300,
            poll_interval_seconds: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/auth/desktop/poll") {
        if (pollShouldDeny) {
          return new Response(
            JSON.stringify({ error: { code: "oauth_flow_denied", message: "授权已取消。" } }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            status: "complete",
            token: "mc_usr_non_gh_token",
            expiresAt: "2028-01-01T00:00:00.000Z",
            inviteRequired: false,
            user: {
              userId: acctId,
              githubId: null,
              githubLogin: null,
              displayName: "al***@example.com",
              primaryProvider: "email",
              identities: [{ provider: "email", subject: "alice@example.com", displayHandle: null, displayName: "al***@example.com", avatarUrl: null, linkedAt: "2026-12-20T00:00:00Z", lastUsedAt: "2026-12-20T00:00:00Z" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/api/cloud/account") {
        seenAuth.push(new Headers(init?.headers).get("authorization") ?? "");
        return new Response(
          JSON.stringify({
            user: {
              userId: acctId,
              githubId: null,
              githubLogin: null,
              displayName: "al***@example.com",
              primaryProvider: "email",
              identities: [{ provider: "email", subject: "alice@example.com", displayHandle: null, displayName: "al***@example.com", avatarUrl: null, linkedAt: "2026-12-20T00:00:00Z", lastUsedAt: "2026-12-20T00:00:00Z" }],
            },
            inviteRequired: false,
            defaultAgentId,
            workspaceAgentId: defaultAgentId,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/api/cloud/identities") {
        seenAuth.push(new Headers(init?.headers).get("authorization") ?? "");
        return new Response(JSON.stringify({ identities: [], availableProviders: [], emailOtpEnabled: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/api/cloud/identities/bind/google/start") {
        return new Response(JSON.stringify({ authorize_url: "https://accounts.google.com/o/oauth2/v2/auth", provider: "google" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/api/cloud/identities/google" && init?.method === "DELETE") {
        return new Response(JSON.stringify({ ok: true, identities: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url.pathname}`);
    };

    const manager = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage,
      fetch: fakeFetch,
      openExternal: async (url: string) => {
        opened.push(url);
      },
      delay: async () => {},
    });

    // Dynamic discovery
    const disc = await manager.getLoginProviders();
    assert.deepEqual(disc.providers.map((p: { id: string }) => p.id), ["github", "google", "wechat_web"]);
    assert.equal(disc.emailOtpEnabled, true);

    // Fallback when old backend lacks /auth/providers
    providersStatus = 404;
    const fallback = await manager.getLoginProviders();
    assert.deepEqual(fallback.providers.map((p: { id: string }) => p.id), ["github"]);
    assert.equal(fallback.emailOtpEnabled, false);

    // Complete non-GitHub login
    await manager.startLogin({ provider: "google" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(seenStartBodies[0]?.provider, "google");
    assert.equal(manager.getState().activeAccountId, acctId);
    assert.equal(manager.getActiveAgentId(), defaultAgentId);
    assert.equal(manager.getAccount()?.githubId, null);
    assert.equal(manager.getAccount()?.displayName, "al***@example.com");

    // Persistence reload keeps non-GitHub account intact
    const reloaded = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage,
      fetch: fakeFetch,
      openExternal: async (url: string) => {
        opened.push(url);
      },
    });
    assert.equal(reloaded.getState().activeAccountId, acctId);
    assert.equal(reloaded.getAccount()?.userId, acctId);
    assert.equal(reloaded.getAccount()?.githubLogin, null);

    // Explicit bind / list / unlink send Bearer token
    await reloaded.listIdentities();
    await reloaded.startBindIdentity("google");
    await reloaded.unlinkIdentity("google", "g-1");
    assert.ok(seenAuth.every((h) => h === "Bearer mc_usr_non_gh_token"));
    assert.ok(opened.some((u) => u.startsWith("https://accounts.google.com")));

    // 403 denied clears loginFlow and surfaces message
    pollShouldDeny = true;
    await manager.startLogin({ provider: "google" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(manager.getState().loginFlow, null);
    assert.match(String(manager.getState().error), /取消/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudSessionManager.refreshAccount persists renewed sessionExpiresAt", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-desktop-renew-"));
  try {
    const userDataDir = join(root, "userData");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    const safeStorage = createFakeSafeStorage();
    const renewedExpiry = "2027-06-22T00:00:00.000Z";
    const fakeFetch = async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://morphz.ai/api/cloud/account") {
        return Response.json({
          user: { githubLogin: "octocat", githubId: 42 },
          inviteRequired: false,
          workspaceOrigin: "https://morphz.ai",
          workspaceAgentId: "u-42",
          edgeGatewayUrl: "https://morphz.cloud/edge",
          sessionExpiresAt: renewedExpiry,
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    const encryptedToken = safeStorage.encryptString("mc_usr_renew_test").toString("base64");
    const configPath = join(userDataDir, "desktop-cloud.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        schemaVersion: 2,
        mode: "cloud",
        activeAccountId: "u-42",
        accounts: [
          {
            id: "u-42",
            account: { githubLogin: "octocat", githubId: 42, inviteRequired: false, workspaceAgentId: "u-42" },
            activeAgentId: "u-42",
            defaultAgentId: "u-42",
            tokenStorage: "safeStorage",
            encryptedToken,
            expiresAt: "2027-01-10T00:00:00.000Z",
          },
        ],
      }),
      { mode: 0o600 },
    );

    const manager = new CloudSessionManager({
      now: sessionNow,
      userDataDir,
      homeDir: join(root, "home"),
      safeStorage,
      fetch: fakeFetch,
      openExternal: async () => {},
    });
    await manager.refreshAccount();
    const saved = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(saved.accounts[0].expiresAt, renewedExpiry);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
