import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Plugin } from "vite";

// Use the exact, verified release archive. Never serve the developer's dist/
// directory: it can also contain test extensions and local build diagnostics.
async function pack() {
  const out = await mkdtemp(join(tmpdir(), "morphz-web-extension-"));
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [
      "scripts/package-browser-extension.mjs",
      "--out-dir",
      out,
    ]);
    const { name } = JSON.parse(stdout);
    const version = /^Morphz-Browser-(\d+\.\d+\.\d+)\.zip$/.exec(name)?.[1];
    if (!version) throw Error("Unexpected browser extension archive");
    return { name, version, bytes: await readFile(join(out, name)) };
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

export function browserExtensionDownload(): Plugin {
  let packaged: ReturnType<typeof pack> | undefined;
  const current = () =>
    (packaged ??= pack().catch((error) => {
      packaged = undefined;
      throw error;
    }));
  return {
    name: "morphz-browser-extension-download",
    transformIndexHtml: {
      order: "pre",
      async handler(html, context) {
        if (context.path.split("?")[0] !== "/browser-extension.html") return;
        const { name, version } = await current();
        return html
          .replace("__EXTENSION_ZIP__", name)
          .replace("__EXTENSION_VERSION__", version);
      },
    },
    async generateBundle() {
      if (!packaged) return;
      const { name, bytes } = await packaged;
      this.emitFile({
        type: "asset",
        fileName: "downloads/" + name,
        source: bytes,
      });
    },
    configureServer(server) {
      // A rebuild can reuse a version while editing the extension locally.
      server.watcher.on("change", (file) => {
        if (
          /[/\\](?:apps[/\\]browser-extension|packages[/\\]core|scripts[/\\](?:package-)?browser-extension)/.test(
            file,
          )
        )
          packaged = undefined;
      });
      server.middlewares.use(async (req, res, next) => {
        if (
          !/^\/downloads\/Morphz-Browser-\d+\.\d+\.\d+\.zip$/.test(
            req.url ?? "",
          )
        )
          return next();
        if (req.method !== "GET" && req.method !== "HEAD")
          return res.writeHead(405).end();
        try {
          const { name, bytes } = await current();
          if (req.url !== "/downloads/" + name) return res.writeHead(404).end();
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Length": bytes.length,
            "Cache-Control": "no-store",
          });
          res.end(req.method === "HEAD" ? undefined : bytes);
        } catch (error) {
          next(error);
        }
      });
    },
  };
}
