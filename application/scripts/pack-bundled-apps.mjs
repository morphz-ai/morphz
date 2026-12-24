import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packCognitiveAppDir } from "../dist/service/apps/cli/src/app-commands.js";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const outDir = resolve(appRoot, "dist", "bundled-apps");

export const BUNDLED_COGNITIVE_APPS = [
  {
    sourceDir: "apps/sharing-sdk-app",
    fileName: "io.morphz.sharing.morphzapp.json",
  },
  {
    sourceDir: "apps/reader-sdk-app",
    fileName: "io.morphz.reader.morphzapp.json",
  },
];

export function packBundledApps(root = appRoot) {
  const targetDir = resolve(root, "dist", "bundled-apps");
  mkdirSync(targetDir, { recursive: true });
  const results = [];
  for (const app of BUNDLED_COGNITIVE_APPS) {
    const sourceDir = resolve(root, app.sourceDir);
    const outPath = join(targetDir, app.fileName);
    const packed = packCognitiveAppDir(sourceDir, { outPath });
    results.push({
      appId: packed.appId,
      version: packed.version,
      assetCount: packed.assetCount,
      totalBytes: packed.totalBytes,
      packageSha256: packed.packageSha256,
      outPath: join("dist", "bundled-apps", app.fileName),
    });
  }
  return results;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const results = packBundledApps();
  console.log(
    JSON.stringify({
      type: "bundled_apps_packed",
      count: results.length,
      apps: results,
    }),
  );
}
