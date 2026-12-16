import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Plugin } from "esbuild";
import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";

// The mounted tests serve a cold bundle rather than Vite's development-module
// graph. Keep the real raw assets and the production App stylesheet pipeline.
export function mountedAppAssets(): Plugin {
  const appStyles = resolve("apps/web/src/styles/app.css");
  return {
    name: "mounted-app-assets",
    setup(builder) {
      builder.initialOptions.loader = {
        ...builder.initialOptions.loader,
        ".png": "file",
        ".webp": "file",
        ".woff": "file",
        ".woff2": "file",
        ".ttf": "file",
      };
      for (const [query, loader] of [["raw", "text"], ["url", "file"]] as const) {
        const namespace = `mounted-app-${query}`;
        builder.onResolve({ filter: new RegExp(`\\?${query}$`) }, async (args) => {
          const result = await builder.resolve(args.path.slice(0, -query.length - 1), {
            resolveDir: args.resolveDir,
            kind: args.kind,
          });
          if (result.errors.length) return { errors: result.errors };
          return { path: result.path, namespace };
        });
        builder.onLoad({ filter: /.*/, namespace }, async ({ path }) => ({
          contents: await readFile(path),
          loader,
        }));
      }
      builder.onLoad({ filter: /app\.css$/ }, async ({ path }) => {
        if (path !== appStyles) return;
        const source = await readFile(path, "utf8");
        const result = await postcss([tailwindcss()]).process(source, { from: path });
        return { contents: result.css, loader: "css", resolveDir: dirname(path) };
      });
      builder.onResolve({ filter: /^\/(?:src|@fs)\// }, ({ path }) => ({
        path: path.startsWith("/src/")
          ? resolve("apps/web", path.slice(1))
          : path.slice("/@fs/".length),
      }));
    },
  };
}
