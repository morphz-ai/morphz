import { createHash } from "node:crypto";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/postcss";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  browserPreviewFrameSources,
  htmlPreviewDocument,
  htmlPreviewDocumentHeaders,
  htmlPreviewDocumentPath,
} from "./packages/core/src/resource-policy.js";
import { STARTUP_THEME_SYNC_SCRIPT } from "./apps/web/src/startup-theme-sync-script.js";

function developmentHtmlPreview(): import("vite").Plugin {
  return {
    name: "isolated-html-preview",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== htmlPreviewDocumentPath) return next();
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405).end();
          return;
        }
        res.writeHead(200, {
          ...htmlPreviewDocumentHeaders,
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(req.method === "HEAD" ? undefined : htmlPreviewDocument);
      });
    },
  };
}
function pdfAssets() {
  const files = new Map<string, Buffer>();
  for (const directory of ["cmaps", "standard_fonts", "wasm"]) {
    const root = resolve("node_modules/pdfjs-dist", directory);
    for (const file of readdirSync(root))
      if (!file.startsWith("LICENSE"))
        files.set(
          `pdfjs/${directory}/${file}`,
          readFileSync(resolve(root, file)),
        );
  }
  // OCR is a separate, lazy Desktop process. Bundle its fixed runtime locally;
  // only the model archives require the user's explicit download confirmation.
  for (const file of [
    "ort-wasm-simd-threaded.wasm",
    "ort-wasm-simd-threaded.mjs",
    "ort-wasm-simd-threaded.jsep.wasm",
    "ort-wasm-simd-threaded.jsep.mjs",
  ])
    files.set(
      `ocr-runtime/${file}`,
      readFileSync(resolve("node_modules/onnxruntime-web/dist", file)),
    );
  return {
    name: "local-pdf-assets",
    generateBundle(this: {
      emitFile: (asset: {
        type: "asset";
        fileName: string;
        source: Buffer;
      }) => unknown;
    }) {
      for (const [fileName, source] of files)
        this.emitFile({ type: "asset", fileName, source });
    },
    configureServer(server: import("vite").ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        const file = files.get(req.url?.slice(1) ?? "");
        if (!file) return next();
        res.setHeader(
          "Content-Type",
          req.url?.endsWith(".wasm")
            ? "application/wasm"
            : "application/octet-stream",
        );
        res.end(file);
      });
    },
  };
}
function startupPreloadPlugin(): import("vite").Plugin {
  const startupThemeSyncHash = createHash("sha256")
    .update(STARTUP_THEME_SYNC_SCRIPT)
    .digest("hex")
    .slice(0, 8);
  const startupThemeSyncFileName = `assets/startup-theme-sync-${startupThemeSyncHash}.js`;
  return {
    name: "startup-preload-entry",
    generateBundle(this: {
      emitFile: (asset: {
        type: "asset";
        fileName: string;
        source: string;
      }) => unknown;
    }) {
      this.emitFile({
        type: "asset",
        fileName: startupThemeSyncFileName,
        source: STARTUP_THEME_SYNC_SCRIPT,
      });
    },
    configureServer(server: import("vite").ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== "/assets/startup-theme-sync.js") return next();
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(STARTUP_THEME_SYNC_SCRIPT);
      });
    },
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        if (!ctx.filename.endsWith("index.html")) return;
        if (ctx.bundle) {
          const items = Object.values(ctx.bundle);
          const preloadChunk = items.find(
            (item) =>
              item.type === "chunk" &&
              item.isEntry &&
              item.name === "startup-preload",
          );
          if (!preloadChunk) return;
          const tags: import("vite").HtmlTagDescriptor[] = [
            {
              tag: "script",
              attrs: {
                type: "module",
                crossorigin: true,
                src: `/${preloadChunk.fileName}`,
              },
              injectTo: "head-prepend",
            },
          ];
          const preloadedChunks = new Set<string>();
          const collectStaticImports = (chunkFileName: string) => {
            if (preloadedChunks.has(chunkFileName)) return;
            const entry = ctx.bundle?.[chunkFileName];
            if (!entry || entry.type !== "chunk") return;
            preloadedChunks.add(entry.fileName);
            for (const imp of entry.imports) {
              collectStaticImports(imp);
            }
          };
          const butterflyChunk = items.find(
            (item) =>
              item.type === "chunk" &&
              item.fileName.includes("startup-butterfly-engine"),
          );
          if (butterflyChunk) {
            collectStaticImports(butterflyChunk.fileName);
          }
          for (const chunkFileName of preloadedChunks) {
            tags.push({
              tag: "link",
              attrs: {
                rel: "modulepreload",
                crossorigin: true,
                href: `/${chunkFileName}`,
              },
              injectTo: "head-prepend",
            });
          }
          for (const item of items) {
            if (
              item.type === "chunk" &&
              !preloadedChunks.has(item.fileName) &&
              (item.fileName.includes("startup-butterfly-engine") ||
                item.fileName.includes("three.module"))
            ) {
              tags.push({
                tag: "link",
                attrs: {
                  rel: "modulepreload",
                  crossorigin: true,
                  href: `/${item.fileName}`,
                },
                injectTo: "head-prepend",
              });
            } else if (
              item.type === "asset" &&
              (item.fileName.includes("wing-fore") ||
                item.fileName.includes("wing-hind"))
            ) {
              tags.push({
                tag: "link",
                attrs: {
                  rel: "preload",
                  as: "image",
                  crossorigin: true,
                  fetchpriority: "high",
                  href: `/${item.fileName}`,
                },
                injectTo: "head-prepend",
              });
            }
          }
          tags.push({
            tag: "script",
            attrs: {
              src: `/${startupThemeSyncFileName}`,
            },
            injectTo: "head",
          });
          return tags;
        }
        return [
          {
            tag: "script",
            attrs: {
              src: "/assets/startup-theme-sync.js",
            },
            injectTo: "head",
          },
          {
            tag: "script",
            attrs: {
              type: "module",
              src: "/src/startup-preload.ts",
            },
            injectTo: "head-prepend",
          },
          {
            tag: "link",
            attrs: {
              rel: "modulepreload",
              href: "/src/startup-butterfly-engine.ts",
            },
            injectTo: "head-prepend",
          },
          {
            tag: "link",
            attrs: {
              rel: "preload",
              as: "image",
              crossorigin: true,
              fetchpriority: "high",
              href: "/src/assets/wing-fore.webp",
            },
            injectTo: "head-prepend",
          },
          {
            tag: "link",
            attrs: {
              rel: "preload",
              as: "image",
              crossorigin: true,
              fetchpriority: "high",
              href: "/src/assets/wing-hind.webp",
            },
            injectTo: "head-prepend",
          },
        ];
      },
    },
  };
}
export default defineConfig({
  root: "apps/web",
  plugins: [developmentHtmlPreview(), react(), pdfAssets(), startupPreloadPlugin()],
  optimizeDeps: {
    include: [
      "three",
      "three/examples/jsm/postprocessing/EffectComposer.js",
      "three/examples/jsm/postprocessing/RenderPass.js",
      "three/examples/jsm/postprocessing/UnrealBloomPass.js",
      "three/examples/jsm/postprocessing/OutputPass.js",
    ],
  },
  css: {
    postcss: {
      plugins: [tailwindcss()],
    },
  },
  // A running bundled desktop can still request a lazy chunk from its loaded
  // build. Keep content-addressed assets across local rebuilds; deleting them
  // would blank that window when it first opens a PDF before a full reload.
  build: {
    outDir: "../../dist/web",
    emptyOutDir: false,
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: {
        app: resolve("apps/web/index.html"),
        ocr: resolve("apps/web/ocr.html"),
        "startup-preload": resolve("apps/web/src/startup-preload.ts"),
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 65419,
    strictPort: true,
    // Pin the local HMR endpoint; desktop development shares this Vite server.
    hmr: { host: "127.0.0.1", clientPort: 65419 },
    proxy: { "/api": { target: "http://127.0.0.1:65420" } },
    headers: {
      "Content-Security-Policy":
        `default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self'; font-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' ws://127.0.0.1:65419; ${browserPreviewFrameSources}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    },
  },
});
