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
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { CloudSessionManager } = require("../apps/desktop/cloud-session.cjs");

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
