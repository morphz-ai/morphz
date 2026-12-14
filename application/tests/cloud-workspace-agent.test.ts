import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWorkspaceAgentHref,
  extractAgentRouteFromPathname,
  readWorkspaceAgentMeta,
  scopeCloudApiUrl,
  scopeCloudFetch,
} from "../apps/web/src/cloud-workspace-agent.js";

function makeFakeDoc(metaJson: string | null): Document {
  return {
    querySelector(selector: string) {
      if (selector === 'meta[name="morphz-workspace-agent"]' && metaJson !== null) {
        return {
          getAttribute(name: string) {
            return name === "content" ? metaJson : null;
          },
        };
      }
      return null;
    },
  } as unknown as Document;
}

function makeFakeWin(pathname: string, hasDesktopApp = false): Window {
  return {
    location: {
      origin: "https://morphz.ai",
      pathname,
    },
    ...(hasDesktopApp ? { morphzDesktop: { application: {} } } : {}),
  } as unknown as Window;
}

test("extractAgentRouteFromPathname 与 readWorkspaceAgentMeta 正确解析 /a/:id 与 /app/a/:id 且在桌面端禁用", () => {
  assert.deepEqual(extractAgentRouteFromPathname("/app/a/ag_mbp/chat"), {
    agentId: "ag_mbp",
    basePath: "/app",
  });
  assert.deepEqual(extractAgentRouteFromPathname("/a/u-418483/"), {
    agentId: "u-418483",
    basePath: "/",
  });
  assert.deepEqual(extractAgentRouteFromPathname("/app"), {
    agentId: null,
    basePath: "/app",
  });

  // Meta tag takes priority in Web mode
  const metaWin = makeFakeWin("/app", false);
  const metaDoc = makeFakeDoc(
    JSON.stringify({
      agentId: "ag_meta",
      title: "Meta Agent",
      sourceKind: "local_imported",
      isDefault: false,
      basePath: "/app",
    }),
  );
  assert.deepEqual(readWorkspaceAgentMeta(metaWin, metaDoc), {
    agentId: "ag_meta",
    title: "Meta Agent",
    sourceKind: "local_imported",
    isDefault: false,
    basePath: "/app",
  });

  // Fallback to URL route when meta tag absent
  assert.deepEqual(readWorkspaceAgentMeta(makeFakeWin("/app/a/ag_url/", false), makeFakeDoc(null)), {
    agentId: "ag_url",
    basePath: "/app",
  });

  // Desktop renderer bridge returns null
  assert.equal(readWorkspaceAgentMeta(makeFakeWin("/a/ag_url/", true), metaDoc), null);
});

test("buildWorkspaceAgentHref 生成规范的 /a/:id 与 /app/a/:id 路径", () => {
  assert.equal(buildWorkspaceAgentHref("ag_1", "/"), "/a/ag_1/");
  assert.equal(buildWorkspaceAgentHref("ag_1", "/app"), "/app/a/ag_1/");
  assert.equal(buildWorkspaceAgentHref("ag_1", "/app/"), "/app/a/ag_1/");
});

test("scopeCloudApiUrl 幂等注入 morphz_agent_id，保留查询与 hash 且跳过非 /api 及桌面端", () => {
  const webWin = makeFakeWin("/app/a/ag_work/", false);
  const webDoc = makeFakeDoc(JSON.stringify({ agentId: "ag_work", basePath: "/app" }));

  assert.equal(
    scopeCloudApiUrl("/api/assets/abc?size=thumb#view", webWin, webDoc),
    "/api/assets/abc?size=thumb&morphz_agent_id=ag_work#view",
  );
  assert.equal(
    scopeCloudApiUrl("/api/assets/abc?morphz_agent_id=ag_other", webWin, webDoc),
    "/api/assets/abc?morphz_agent_id=ag_other",
  );
  assert.equal(
    scopeCloudApiUrl("https://morphz.ai/api/cloud/agents", webWin, webDoc),
    "https://morphz.ai/api/cloud/agents?morphz_agent_id=ag_work",
  );
  assert.equal(
    scopeCloudApiUrl("https://other.example.com/api/data", webWin, webDoc),
    "https://other.example.com/api/data",
  );
  assert.equal(
    scopeCloudApiUrl("/assets/logo.png", webWin, webDoc),
    "/assets/logo.png",
  );

  // Desktop mode never mutates URLs
  const desktopWin = makeFakeWin("/app/a/ag_work/", true);
  assert.equal(
    scopeCloudApiUrl("/api/assets/abc", desktopWin, webDoc),
    "/api/assets/abc",
  );
});

test("scopeCloudFetch 仅为同源 /api 请求注入 X-Morphz-Agent-Id 且不覆盖显式请求头", async () => {
  const webWin = makeFakeWin("/app/a/ag_work/", false);
  const webDoc = makeFakeDoc(JSON.stringify({ agentId: "ag_work", basePath: "/app" }));
  const captured: Array<{ url: string; header: string | null }> = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    captured.push({ url: String(input), header: h.get("X-Morphz-Agent-Id") });
    return new Response("{}");
  }) as typeof fetch;

  await scopeCloudFetch("/api/platform/bootstrap", undefined, webWin, webDoc, fakeFetch);
  await scopeCloudFetch(
    "/api/cloud/agents",
    { headers: { "X-Morphz-Agent-Id": "ag_explicit" } },
    webWin,
    webDoc,
    fakeFetch,
  );
  await scopeCloudFetch("https://cdn.example.com/api/x", undefined, webWin, webDoc, fakeFetch);

  const desktopWin = makeFakeWin("/app/a/ag_work/", true);
  await scopeCloudFetch("/api/platform/bootstrap", undefined, desktopWin, webDoc, fakeFetch);

  assert.deepEqual(captured, [
    { url: "/api/platform/bootstrap", header: "ag_work" },
    { url: "/api/cloud/agents", header: "ag_explicit" },
    { url: "https://cdn.example.com/api/x", header: null },
    { url: "/api/platform/bootstrap", header: null },
  ]);
});
