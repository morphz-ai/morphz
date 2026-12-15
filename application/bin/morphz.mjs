#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const builtEntry = join(here, "..", "dist", "service", "apps", "cli", "src", "main.js");

if (!existsSync(builtEntry)) {
  console.error(
    "未找到编译后的 CLI 入口，请先在 application 目录运行 `npm run build`，或使用 `npm run cli -- ...` 运行。",
  );
  process.exit(1);
}

const mod = await import(pathToFileURL(builtEntry).href);
const code = await mod.runCli(process.argv.slice(2));
if (typeof code === "number" && code !== 0) {
  process.exitCode = code;
}
