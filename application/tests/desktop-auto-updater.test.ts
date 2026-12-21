import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildLatestDownloadManifest,
  buildSquirrelMacFeed,
  sha256File,
  // @ts-expect-error ESM script without .d.ts declaration
} from "../scripts/mac-release-manifest.mjs";

const require = createRequire(import.meta.url);
const {
  DEFAULT_UPDATE_BASE_URL,
  DesktopAutoUpdater,
  resolveDesktopUpdateFeedUrl,
} = require("../apps/desktop/auto-updater.cjs");
const { registerDesktopShutdown } = require("../apps/desktop/shutdown.cjs");

class FakeAutoUpdater extends EventEmitter {
  feeds: Array<{ url: string; serverType?: string }> = [];
  checks = 0;
  quits = 0;
  throwOnCheck: Error | null = null;
  setFeedURL(opts: { url: string; serverType?: string }) {
    this.feeds.push(opts);
  }
  checkForUpdates() {
    this.checks += 1;
    if (this.throwOnCheck) throw this.throwOnCheck;
  }
  quitAndInstall() {
    this.quits += 1;
  }
}

test("resolveDesktopUpdateFeedUrl uses dl.morphz.ai by default and rejects insecure feeds", () => {
  assert.equal(DEFAULT_UPDATE_BASE_URL, "https://dl.morphz.ai");
  assert.equal(
    resolveDesktopUpdateFeedUrl({ platform: "darwin", arch: "arm64" }),
    "https://dl.morphz.ai/desktop/mac/arm64/RELEASES.json",
  );
  assert.equal(
    resolveDesktopUpdateFeedUrl({ platform: "darwin", arch: "x64" }),
    "https://dl.morphz.ai/desktop/mac/x64/RELEASES.json",
  );
  assert.equal(
    resolveDesktopUpdateFeedUrl({
      platform: "darwin",
      explicitFeedUrl: "http://127.0.0.1:4123/RELEASES.json",
    }),
    "http://127.0.0.1:4123/RELEASES.json",
  );
  assert.throws(() =>
    resolveDesktopUpdateFeedUrl({
      platform: "darwin",
      explicitFeedUrl: "http://insecure.example.com/RELEASES.json",
    }),
  );
  assert.equal(resolveDesktopUpdateFeedUrl({ platform: "linux" }), null);
});

test("DesktopAutoUpdater stays disabled on development builds and never calls Electron APIs", async () => {
  const fake = new FakeAutoUpdater();
  const updater = new DesktopAutoUpdater({
    autoUpdater: fake,
    currentVersion: "0.1.5",
    platform: "darwin",
    arch: "arm64",
    isPackaged: false,
    developmentBundle: true,
    initialCheckDelayMs: -1,
    checkIntervalMs: 0,
  });
  const state = updater.start();
  assert.equal(state.enabled, false);
  assert.equal(state.status, "disabled");
  assert.equal(state.disabledReason, "development_build");
  await updater.checkForUpdates({ manual: true });
  assert.equal(fake.feeds.length, 0);
  assert.equal(fake.checks, 0);
  updater.dispose();
});

test("DesktopAutoUpdater runs checking -> downloading -> ready and gracefully quits before quitAndInstall", async () => {
  const fake = new FakeAutoUpdater();
  const calls: string[] = [];
  const snapshots: string[] = [];
  const updater = new DesktopAutoUpdater({
    autoUpdater: fake,
    currentVersion: "0.1.5",
    platform: "darwin",
    arch: "arm64",
    isPackaged: true,
    developmentBundle: false,
    env: {},
    initialCheckDelayMs: -1,
    checkIntervalMs: 0,
    prepareForQuit: async () => {
      calls.push("prepareForQuit");
      return true;
    },
    onStateChange: (s: { status: string }) => snapshots.push(s.status),
  });
  fake.quitAndInstall = () => {
    calls.push("quitAndInstall");
  };

  updater.start();
  assert.deepEqual(fake.feeds, [
    {
      url: "https://dl.morphz.ai/desktop/mac/arm64/RELEASES.json",
      serverType: "json",
    },
  ]);

  await updater.checkForUpdates({ manual: true });
  assert.equal(updater.getState().status, "checking");

  // Duplicate check while already checking is ignored
  await updater.checkForUpdates({ manual: true });
  assert.equal(fake.checks, 1);

  fake.emit("update-available");
  assert.equal(updater.getState().status, "downloading");

  fake.emit("update-downloaded", {}, "Bug fixes", "v0.1.6", new Date("2026-12-21T00:00:00Z"));
  const ready = updater.getState();
  assert.equal(ready.status, "ready");
  assert.equal(ready.availableVersion, "0.1.6");
  assert.equal(ready.releaseNotes, "Bug fixes");

  await updater.installUpdate();
  assert.deepEqual(calls, ["prepareForQuit", "quitAndInstall"]);
  assert.ok(snapshots.includes("ready"));
  updater.dispose();
});

test("DesktopAutoUpdater aborts quitAndInstall when prepareForQuit fails", async () => {
  const fake = new FakeAutoUpdater();
  const updater = new DesktopAutoUpdater({
    autoUpdater: fake,
    currentVersion: "0.1.5",
    platform: "darwin",
    arch: "arm64",
    isPackaged: true,
    developmentBundle: false,
    env: {},
    initialCheckDelayMs: -1,
    checkIntervalMs: 0,
    prepareForQuit: async () => false,
  });

  updater.start();
  fake.emit("update-downloaded", {}, "Notes", "v0.1.6", "2026-12-21T00:00:00Z");
  const after = await updater.installUpdate();
  assert.equal(fake.quits, 0);
  assert.equal(after.installing, false);
  assert.match(after.error || "", /取消重启更新/);
  updater.dispose();
});

test("DesktopAutoUpdater suppresses background check errors while surfacing manual check errors", async () => {
  const fake = new FakeAutoUpdater();
  const updater = new DesktopAutoUpdater({
    autoUpdater: fake,
    currentVersion: "0.1.5",
    platform: "darwin",
    arch: "arm64",
    isPackaged: true,
    developmentBundle: false,
    env: {},
    initialCheckDelayMs: -1,
    checkIntervalMs: 0,
  });
  updater.start();

  await updater.checkForUpdates({ manual: false });
  fake.emit("error", new Error("net::ERR_INTERNET_DISCONNECTED"));
  assert.equal(updater.getState().status, "idle");
  assert.equal(updater.getState().error, null);

  await updater.checkForUpdates({ manual: true });
  fake.emit("error", new Error("net::ERR_INTERNET_DISCONNECTED"));
  assert.equal(updater.getState().status, "error");
  assert.match(updater.getState().error || "", /网络连接不可用/);
  updater.dispose();
});

test("registerDesktopShutdown prepareForQuit runs close/flush/guard once and lets subsequent before-quit pass through", async () => {
  const appEmitter = new EventEmitter();
  const exitEmitter = new EventEmitter();
  const order: string[] = [];
  const shutdown = registerDesktopShutdown({
    app: appEmitter,
    hasApplication: () => true,
    close: async () => {
      order.push("close");
    },
    flush: async () => {
      order.push("flush");
    },
    prepareGuard: async () => {
      order.push("guard");
      return { arm: () => order.push("arm"), dispose: () => {} };
    },
    reportFailure: (err: unknown) => {
      throw err;
    },
    exitEvents: exitEmitter,
  });

  assert.equal(await shutdown.prepareForQuit(), true);
  assert.equal(await shutdown.prepareForQuit(), true);
  assert.deepEqual(order, ["close", "flush", "guard"]);
  assert.equal(shutdown.isPrepared(), true);

  let prevented = false;
  appEmitter.emit("before-quit", {
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, false);

  exitEmitter.emit("exit");
  assert.deepEqual(order, ["close", "flush", "guard", "arm"]);
});

test("mac-release-manifest builds valid Squirrel.Mac feed, merges history, and hashes files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-manifest-"));
  try {
    const sample = join(dir, "sample.zip");
    writeFileSync(sample, "hello-morphz");
    const hashed = await sha256File(sample);
    assert.equal(hashed.size, 12);
    assert.equal(hashed.sha256.length, 64);

    const v1 = buildSquirrelMacFeed({
      version: "0.1.5",
      arch: "arm64",
      baseUrl: "https://dl.morphz.ai",
      zipFilename: "Morphz-0.1.5-arm64.zip",
      zipSha256: hashed.sha256,
      zipSize: hashed.size,
      pubDate: "2026-12-20T00:00:00Z",
      notes: "Initial release",
    });
    const v2 = buildSquirrelMacFeed({
      version: "0.1.6",
      arch: "arm64",
      baseUrl: "https://dl.morphz.ai",
      zipFilename: "Morphz-0.1.6-arm64.zip",
      zipSha256: hashed.sha256,
      zipSize: hashed.size,
      pubDate: "2026-12-21T00:00:00Z",
      notes: "Second release",
      previousFeed: v1,
    });
    assert.equal(v2.currentRelease, "0.1.6");
    assert.equal(v2.releases.length, 2);
    assert.equal(
      v2.releases[0].updateTo.url,
      "https://dl.morphz.ai/desktop/mac/arm64/Morphz-0.1.6-arm64.zip",
    );
    assert.equal(v2.releases[1].version, "0.1.5");

    const latest = buildLatestDownloadManifest({
      version: "0.1.6",
      arch: "arm64",
      baseUrl: "https://dl.morphz.ai",
      dmg: { filename: "Morphz-0.1.6-arm64.dmg", sha256: hashed.sha256, size: 123 },
      zip: { filename: "Morphz-0.1.6-arm64.zip", sha256: hashed.sha256, size: 456 },
      pubDate: "2026-12-21T00:00:00Z",
      notes: "Second release",
    });
    assert.equal(
      latest.dmg.url,
      "https://dl.morphz.ai/desktop/mac/arm64/Morphz-0.1.6-arm64.dmg",
    );
    assert.equal(
      latest.zip.url,
      "https://dl.morphz.ai/desktop/mac/arm64/Morphz-0.1.6-arm64.zip",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
