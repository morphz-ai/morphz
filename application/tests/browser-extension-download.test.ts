import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "vite";
import { browserExtensionDownload } from "../browser-extension-download.js";

test("Web installs the same verified, versioned ZIP as the release packager", async () => {
  const root = await mkdtemp(join(tmpdir(), "morphz-extension-download-"));
  try {
    const outDir = join(root, "web");
    await build({
      configFile: false,
      root: resolve("apps/web"),
      plugins: [browserExtensionDownload()],
      logLevel: "silent",
      build: {
        outDir,
        emptyOutDir: true,
        copyPublicDir: false,
        rolldownOptions: { input: resolve("apps/web/browser-extension.html") },
      },
    });
    const archive = JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/package-browser-extension.mjs", "--out-dir", root],
        { encoding: "utf8", env: { ...process.env, TZ: "UTC" } },
      ),
    );
    const [page, downloads, file] = await Promise.all([
      readFile(join(outDir, "browser-extension.html"), "utf8"),
      readdir(join(outDir, "downloads")),
      readFile(join(outDir, "downloads", archive.name)),
    ]);
    assert.deepEqual(downloads, [archive.name]);
    assert.ok(page.includes(`href="/downloads/${archive.name}" download`));
    assert.equal(
      createHash("sha256").update(file).digest("hex"),
      archive.sha256,
    );
    assert.match(page, /chrome:\/\/extensions\//);
    assert.match(page, /edge:\/\/extensions\//);
    assert.match(page, /连接浏览器工作区/);
    assert.match(page, /连接这台 Mac/);
    assert.doesNotMatch(page, /__EXTENSION_|href="https?:|src="https?:/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
