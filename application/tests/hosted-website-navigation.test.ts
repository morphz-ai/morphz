import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  hostedWebsiteHomeHref,
  hostedWebsiteLogoutTarget,
  logoutHostedWebWorkspace,
} from "../apps/web/src/hosted-website-navigation.js";

test("hostedWebsiteHomeHref 与 hostedWebsiteLogoutTarget 仅在托管 Web 工作空间返回预期目标", () => {
  assert.equal(
    hostedWebsiteHomeHref({
      pathname: "/app",
      cloudWorkspaceProjection: true,
      hasDesktopBridge: false,
    }),
    "/?home=1",
  );
  assert.equal(
    hostedWebsiteHomeHref({
      pathname: "/app/thread",
      cloudWorkspaceProjection: true,
      hasDesktopBridge: false,
    }),
    "/?home=1",
  );
  assert.equal(
    hostedWebsiteHomeHref({
      pathname: "/",
      cloudWorkspaceProjection: true,
      hasDesktopBridge: false,
    }),
    undefined,
  );
  assert.equal(
    hostedWebsiteHomeHref({
      pathname: "/app",
      cloudWorkspaceProjection: undefined,
      hasDesktopBridge: false,
    }),
    undefined,
  );
  assert.equal(
    hostedWebsiteHomeHref({
      pathname: "/app",
      cloudWorkspaceProjection: true,
      hasDesktopBridge: true,
    }),
    undefined,
  );

  assert.equal(
    hostedWebsiteLogoutTarget({
      pathname: "/app",
      cloudWorkspaceProjection: true,
      hasDesktopBridge: false,
    }),
    "/login",
  );
  assert.equal(
    hostedWebsiteLogoutTarget({
      pathname: "/app/project",
      cloudWorkspaceProjection: true,
      hasDesktopBridge: false,
    }),
    "/login",
  );
  assert.equal(
    hostedWebsiteLogoutTarget({
      pathname: "/",
      cloudWorkspaceProjection: true,
      hasDesktopBridge: false,
    }),
    "/",
  );
  assert.equal(
    hostedWebsiteLogoutTarget({
      pathname: "/app",
      cloudWorkspaceProjection: undefined,
      hasDesktopBridge: false,
    }),
    undefined,
  );
  assert.equal(
    hostedWebsiteLogoutTarget({
      pathname: "/app",
      cloudWorkspaceProjection: true,
      hasDesktopBridge: true,
    }),
    undefined,
  );
});

test("logoutHostedWebWorkspace 发送同源 POST /auth/logout 并仅在成功时跳转", async () => {
  const originalWindow = globalThis.window;
  let assignedUrl = "";
  (globalThis as { window?: unknown }).window = {
    location: {
      assign(url: string) {
        assignedUrl = url;
      },
    },
  };
  try {
    await logoutHostedWebWorkspace("/login", async (input, init) => {
      assert.equal(input, "/auth/logout");
      assert.equal(init?.method, "POST");
      assert.equal(init?.credentials, "same-origin");
      return Response.json({ ok: true }, { status: 200 });
    });
    assert.equal(assignedUrl, "/login");

    assignedUrl = "";
    await assert.rejects(
      () =>
        logoutHostedWebWorkspace("/login", async () =>
          Response.json({ error: { message: "forbidden" } }, { status: 403 }),
        ),
      /退出登录失败/,
    );
    assert.equal(assignedUrl, "");
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test("shell.css 仅在 Mac 桌面端为红绿灯保留 47px 顶部间距，Web 端默认 8px", () => {
  const shellCss = readFileSync(
    resolve(process.cwd(), "apps/web/src/styles/shell.css"),
    "utf8",
  );
  assert.match(
    shellCss,
    /\.sidebar-header\s*\{[^}]*margin-top:\s*8px;/s,
  );
  assert.match(
    shellCss,
    /\.app\[data-desktop="mac"\]\s+\.sidebar-header\s*\{\s*margin-top:\s*47px;\s*\}/s,
  );
});
