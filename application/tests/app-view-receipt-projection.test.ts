import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  applicationManifestSchema,
  browserApplication,
  objectsApplication,
  readerApplication,
  scriptStudioApplication,
  terminalApplication,
  type ApplicationInstance,
  writingApplication,
} from "../packages/core/src/applications.js";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { authenticatedHttp } from "./fixtures/actual-mounted-client-test.js";
import { withOperationHttp } from "./fixtures/operation-delivery-http.js";

const sandboxManifest = applicationManifestSchema.parse({
  format: "morphz-app/v1",
  id: "test.sandbox.fastpath",
  version: "1.0.0",
  title: "沙箱测试应用",
  description: "验证第三方沙箱应用服务端快路径",
  icon: "book",
  permissions: ["artifacts.read", "input.compose"],
  harness: { id: "test-harness", version: "1.0.0" },
  ui: { type: "sandbox", html: "<!doctype html><p>sandbox</p>" },
});

test(
  "builtin app views launch, save, close, survive remount, and beat stale refresh with zero HTTP requests",
  { timeout: 90000 },
  async (t) => {
    await withOperationHttp("builtin-app-views-local-zero-http", t.signal, async (context) => {
      const initial = await context.client.snapshot();
      assert(initial);
      const desk = initial.workspace.projects.find(
        (project) => project.kind === "desk",
      );
      assert(desk, "personal desk exists");

      await context.client.page.waitForFunction(
        () =>
          Reflect.get(window, "actualMountedClient").report()
            .networkPending === 0,
      );
      const beforeCount = (await context.reads()).length;

      // Launch all 6 builtin apps with ZERO HTTP requests.
      const launchedIds = new Map<string, string>();
      for (const app of [
        scriptStudioApplication,
        browserApplication,
        readerApplication,
        objectsApplication,
        writingApplication,
        terminalApplication,
      ]) {
        const receipt = await context.client.call("execute", [
          {
            type: "launch-application",
            workspaceId: desk.id,
            applicationId: app.id,
            applicationVersion: app.version,
          },
        ]);
        assert(
          receipt.entityId.startsWith("local-view:"),
          `builtin ${app.id} created local-view ID`,
        );
        launchedIds.set(app.id, receipt.entityId);
      }

      const launchedSnapshot = await context.client.snapshot();
      assert(launchedSnapshot);
      for (const app of [
        scriptStudioApplication,
        browserApplication,
        readerApplication,
        objectsApplication,
        writingApplication,
        terminalApplication,
      ]) {
        const instance: ApplicationInstance | undefined =
          launchedSnapshot.workspace.applicationInstances.find(
            (item: ApplicationInstance) => item.id === launchedIds.get(app.id),
          );
        if (!instance)
          throw new assert.AssertionError({
            message: `builtin ${app.id} is open immediately`,
          });
        assert.equal(instance.status, "open");
        assert.equal(instance.revision, 1);
      }

      // Save browser state and re-launch reader state with ZERO HTTP requests.
      const browserInstance = launchedSnapshot.workspace.applicationInstances.find(
        (item) => item.id === launchedIds.get(browserApplication.id),
      )!;
      await context.client.call("execute", [
        {
          type: "set-application-state",
          instanceId: browserInstance.id,
          expectedRevision: browserInstance.revision,
          state: { url: "https://morphz.ai" },
        },
      ]);

      // Close writing app with ZERO HTTP requests.
      const writingInstance = launchedSnapshot.workspace.applicationInstances.find(
        (item) => item.id === launchedIds.get(writingApplication.id),
      )!;
      await context.client.call("execute", [
        {
          type: "close-application",
          instanceId: writingInstance.id,
          expectedRevision: writingInstance.revision,
        },
      ]);

      const afterZeroHttpReads = await context.reads();
      assert.equal(
        afterZeroHttpReads.length,
        beforeCount,
        "launch, save, and close of builtin apps issued 0 HTTP requests",
      );

      const postOpSnapshot = await context.client.snapshot();
      assert.equal(
        postOpSnapshot?.workspace.applicationInstances.find(
          (item) => item.id === browserInstance.id,
        )?.state.url,
        "https://morphz.ai",
      );
      assert.equal(
        postOpSnapshot?.workspace.applicationInstances.some(
          (item) => item.id === writingInstance.id,
        ),
        false,
      );

      // Remount survives via scoped localStorage.
      await context.remount();
      const remounted = await context.client.snapshot();
      assert(remounted);
      assert.equal(
        remounted.workspace.applicationInstances.find(
          (item) => item.applicationId === browserApplication.id,
        )?.state.url,
        "https://morphz.ai",
      );
      assert.equal(
        remounted.workspace.applicationInstances.some(
          (item) => item.applicationId === writingApplication.id,
        ),
        false,
      );
      assert.equal(
        remounted.workspace.applicationInstances.some(
          (item) => item.applicationId === terminalApplication.id,
        ),
        true,
      );

      // In-flight refreshOnce cannot overwrite a local reopen or local close made mid-flight.
      const heldRefreshNav = await context.holdNext(
        "/api/platform/runtime-navigation",
      );
      const inFlightRefreshId = await context.client.start("refresh", []);
      await heldRefreshNav.reached();

      const preInFlightReads = (await context.reads()).length;
      const reopenedWriting = await context.client.call("execute", [
        {
          type: "launch-application",
          workspaceId: desk.id,
          applicationId: writingApplication.id,
          applicationVersion: writingApplication.version,
        },
      ]);
      const openTerminal = (await context.client.snapshot())!
        .workspace.applicationInstances.find(
          (item) => item.applicationId === terminalApplication.id,
        )!;
      await context.client.call("execute", [
        {
          type: "close-application",
          instanceId: openTerminal.id,
          expectedRevision: openTerminal.revision,
        },
      ]);
      assert.equal(
        (await context.reads()).length,
        preInFlightReads,
        "mid-refresh local launch/close still makes 0 HTTP requests",
      );

      await heldRefreshNav.release();
      assert.equal(await context.client.finish(inFlightRefreshId), true);
      await context.client.page.waitForFunction(
        () =>
          Reflect.get(window, "actualMountedClient").report()
            .networkPending === 0,
      );

      const postRefreshSnapshot = await context.client.snapshot();
      assert(postRefreshSnapshot);
      assert.equal(
        postRefreshSnapshot.workspace.applicationInstances.some(
          (item) => item.id === reopenedWriting.entityId,
        ),
        true,
        "in-flight refresh preserved newly opened local builtin view",
      );
      assert.equal(
        postRefreshSnapshot.workspace.applicationInstances.some(
          (item) => item.id === openTerminal.id,
        ),
        false,
        "in-flight refresh kept locally closed builtin view closed",
      );
      assert.equal(
        (await context.reads()).some((r) =>
          r.path.startsWith("/api/platform/app-views/"),
        ),
        false,
        "builtin view lifecycle never called /api/platform/app-views/*",
      );
    }, { cloudWorkspaceProjection: true });
  },
);

test(
  "server-originated builtin view stays dismissed after local close until server revision advances",
  { timeout: 90000 },
  async (t) => {
    await withOperationHttp("builtin-app-view-server-dismiss", t.signal, async (context) => {
      const initial = await context.client.snapshot();
      assert(initial);
      const desk = initial.workspace.projects.find(
        (project) => project.kind === "desk",
      );
      assert(desk);

      const serverClient = await PlatformClient.connect(
        authenticatedHttp(context.client),
      );
      const serverView = await serverClient.launchAppView({
        commandId: randomUUID(),
        projectId: desk.id,
        appId: browserApplication.id,
        packageVersion: browserApplication.version,
        state: { url: "https://initial.morphz.ai" },
      });
      await context.client.call("refresh", []);

      const mountedServerView = (await context.client.snapshot())!
        .workspace.applicationInstances.find(
          (item) => item.id === serverView.id,
        );
      assert(mountedServerView, "server builtin view appears on initial refresh");
      assert.equal(mountedServerView.state.url, "https://initial.morphz.ai");

      await context.client.page.waitForFunction(
        () =>
          Reflect.get(window, "actualMountedClient").report()
            .networkPending === 0,
      );
      const beforeCloseCount = (await context.reads()).length;

      // Close server builtin view locally -> 0 HTTP requests.
      await context.client.call("execute", [
        {
          type: "close-application",
          instanceId: mountedServerView.id,
          expectedRevision: mountedServerView.revision,
        },
      ]);
      assert.equal(
        (await context.reads()).length,
        beforeCloseCount,
        "local close of server builtin view made 0 HTTP requests",
      );
      assert.equal(
        (await context.client.snapshot())!.workspace.applicationInstances.some(
          (item) => item.id === serverView.id,
        ),
        false,
      );

      // Refresh while server revision is unchanged -> stays hidden.
      await context.client.call("refresh", []);
      assert.equal(
        (await context.client.snapshot())!.workspace.applicationInstances.some(
          (item) => item.id === serverView.id,
        ),
        false,
        "dismissed server builtin view stays hidden when server revision is unchanged",
      );

      // Advance server revision (simulating Agent reopening/updating the view).
      await serverClient.saveAppView({
        commandId: randomUUID(),
        viewId: serverView.id,
        expectedRevision: serverView.revision,
        state: { url: "https://agent-reopened.morphz.ai" },
      });
      await context.client.call("refresh", []);
      const resurrected = (await context.client.snapshot())!
        .workspace.applicationInstances.find(
          (item) => item.id === serverView.id,
        );
      assert(resurrected, "server advancing revision un-dismisses the view");
      assert.equal(resurrected.state.url, "https://agent-reopened.morphz.ai");
    }, { cloudWorkspaceProjection: true });
  },
);

test(
  "concurrent create-project with builtin launch-application still completes full refresh for the new project",
  { timeout: 90000 },
  async (t) => {
    await withOperationHttp("app-view-mixed-concurrent-mutation", t.signal, async (context) => {
      const initial = await context.client.snapshot();
      assert(initial);
      const desk = initial.workspace.projects.find(
        (project) => project.kind === "desk",
      );
      assert(desk);
      const projectCommandId = randomUUID();
      const [projectReceipt, launchReceipt] = await Promise.all([
        context.client.call(
          "execute",
          [
            { type: "create-project", title: "Concurrent Mixed Project" },
            false,
            undefined,
            projectCommandId,
          ],
          "project-slot",
        ),
        context.client.call(
          "execute",
          [
            {
              type: "launch-application",
              workspaceId: desk.id,
              applicationId: scriptStudioApplication.id,
              applicationVersion: scriptStudioApplication.version,
            },
          ],
          "app-slot",
        ),
      ]);
      const finalSnapshot = await context.client.snapshot();
      assert(finalSnapshot);
      assert(
        finalSnapshot.workspace.projects.some(
          (project) => project.id === projectReceipt.entityId,
        ),
        "non-app-view mutation still refreshed newly created project",
      );
      assert(
        finalSnapshot.workspace.applicationInstances.some(
          (instance) => instance.id === launchReceipt.entityId,
        ),
        "local builtin app-view instance is present after mixed concurrent mutations",
      );
    }, { cloudWorkspaceProjection: true });
  },
);

test(
  "sandbox app views still confirm native receipts via server fast-path, guard stale refresh, and survive PlatformClient rotation",
  { timeout: 90000 },
  async (t) => {
    await withOperationHttp("sandbox-app-view-receipt-projection", t.signal, async (context) => {
      await context.client.call("execute", [
        { type: "install-application", manifest: sandboxManifest },
      ]);
      const initial = await context.client.snapshot();
      assert(initial);
      const desk = initial.workspace.projects.find(
        (project) => project.kind === "desk",
      );
      assert(desk, "personal desk exists");

      // Hold background navigation reads indefinitely while launching sandbox app.
      const heldNavigation = await context.holdNext(
        "/api/platform/runtime-navigation",
      );
      const launchReceipt = await context.client.call("execute", [
        {
          type: "launch-application",
          workspaceId: desk.id,
          applicationId: sandboxManifest.id,
          applicationVersion: sandboxManifest.version,
        },
      ]);
      const launchedSnapshot = await context.client.snapshot();
      const launchedInstance = launchedSnapshot?.workspace.applicationInstances.find(
        (instance) => instance.id === launchReceipt.entityId,
      );
      assert(launchedInstance);
      assert.equal(launchedInstance.status, "open");
      assert.equal(launchedInstance.revision, 1);

      await heldNavigation.release();
      await context.client.page.waitForFunction(
        () =>
          Reflect.get(window, "actualMountedClient").report()
            .networkPending === 0,
      );

      // Even if background reconciliation fails with HTTP 500, saving & closing confirm immediately.
      await context.interceptNext("/api/platform/runtime-navigation", 500);
      await context.client.call("execute", [
        {
          type: "set-application-state",
          instanceId: launchedInstance.id,
          expectedRevision: launchedInstance.revision,
          state: { view: "outline" },
        },
      ]);
      const savedInstance = (await context.client.snapshot())!
        .workspace.applicationInstances.find(
          (item) => item.id === launchedInstance.id,
        )!;
      assert.equal(savedInstance.revision, 2);
      assert.equal(savedInstance.state.view, "outline");

      // Hold /api/platform/app-views/close mid-flight, rotate PlatformClient via refresh(),
      // and hold follow-up runtime-navigation to verify close still settles immediately.
      const heldClose = await context.holdNext("/api/platform/app-views/close");
      const closeCallId = await context.client.start("execute", [
        {
          type: "close-application",
          instanceId: savedInstance.id,
          expectedRevision: savedInstance.revision,
        },
      ]);
      await heldClose.reached();
      await context.client.call("refresh", []);

      const heldFollowupNav = await context.holdNext(
        "/api/platform/runtime-navigation",
      );
      await heldClose.release();
      const closeReceipt = await context.client.finish(closeCallId);
      assert.equal(closeReceipt.entityId, savedInstance.id);
      assert.equal(
        (await context.client.snapshot())!.workspace.applicationInstances.some(
          (instance) => instance.id === savedInstance.id,
        ),
        false,
      );
      await heldFollowupNav.release();

      // Re-launch and verify older in-flight refreshOnce cannot overwrite sandbox launch receipt.
      await context.client.page.waitForFunction(
        () =>
          Reflect.get(window, "actualMountedClient").report()
            .networkPending === 0,
      );
      const beforeAppViewsCount = (await context.reads()).filter(
        (r) => r.path === "/api/platform/app-views" && r.method === "GET",
      ).length;
      const heldStaleRead = await context.holdNext(
        "/api/platform/runtime-navigation",
      );
      const staleRefreshId = await context.client.start("refresh", []);
      await heldStaleRead.reached();
      await context.client.page.waitForFunction(
        (minCount) =>
          Reflect.get(window, "actualMountedClient")
            .reads()
            .filter(
              (r: { path: string; method: string }) =>
                r.path === "/api/platform/app-views" && r.method === "GET",
            ).length > minCount,
        beforeAppViewsCount,
      );
      const relaunchedReceipt = await context.client.call("execute", [
        {
          type: "launch-application",
          workspaceId: desk.id,
          applicationId: sandboxManifest.id,
          applicationVersion: sandboxManifest.version,
        },
      ]);
      const heldReconcileAppViews = await context.holdNext(
        "/api/platform/app-views",
      );
      await heldStaleRead.release();
      await heldReconcileAppViews.reached();
      assert.equal(
        (await context.client.snapshot())!.workspace.applicationInstances.some(
          (item) => item.id === relaunchedReceipt.entityId,
        ),
        true,
        "older in-flight refreshOnce did not overwrite sandbox native app-view receipt",
      );
      await heldReconcileAppViews.release();
      assert.equal(await context.client.finish(staleRefreshId), true);
    });
  },
);
