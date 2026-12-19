import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Writable } from "node:stream";
import { parseCognitiveAppManifestV1 } from "../../../packages/cognitive-app-sdk/src/protocol.js";

export type AppValidationResult = Readonly<{
  valid: true;
  dir: string;
  manifestPath: string;
  manifestSha256: string;
  format: string;
  appId: string;
  name: string;
  version: string;
  trustTier: string;
  operationCount: number;
  assets: readonly {
    readonly path: string;
    readonly filePath: string;
    readonly mimeType: string;
    readonly byteLength: number;
    readonly sha256: string;
  }[];
  warnings: readonly string[];
}>;

export type AppPackResult = Readonly<{
  outPath: string;
  appId: string;
  version: string;
  packageSha256: string;
  assetCount: number;
  totalBytes: number;
}>;

function resolveManifestFile(appDir: string): string {
  const absDir = resolve(appDir);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    throw new Error(`应用目录不存在: ${absDir}`);
  }
  const manifestPath = join(absDir, "manifest.json");
  if (existsSync(manifestPath)) return manifestPath;
  const definitionPath = join(absDir, "definition.json");
  if (existsSync(definitionPath)) return definitionPath;
  throw new Error(`在目录中未找到 manifest.json 或 definition.json: ${absDir}`);
}

function guessMimeType(assetPath: string): string {
  const lower = assetPath.toLowerCase();
  if (lower.endsWith(".html")) return "text/html;charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript;charset=utf-8";
  if (lower.endsWith(".css")) return "text/css;charset=utf-8";
  if (lower.endsWith(".json")) return "application/json;charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

function resolveInsideAppDir(appDir: string, relPath: string): string {
  const clean = relPath.replace(/^\/+/, "");
  const candidate = resolve(appDir, clean);
  const rel = relative(appDir, candidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`UI 资源路径超出应用目录范围: ${relPath}`);
  }
  if (!existsSync(candidate) || !statSync(candidate).isFile()) {
    throw new Error(`UI 资源文件不存在: ${relPath}`);
  }
  return candidate;
}

/** Validate a cognitive app directory's manifest and declared UI package assets. */
export function validateCognitiveAppDir(appDir: string): AppValidationResult {
  const absDir = resolve(appDir);
  const manifestPath = resolveManifestFile(absDir);
  const rawBytes = readFileSync(manifestPath);
  const manifestSha256 = createHash("sha256").update(rawBytes).digest("hex");
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawBytes.toString("utf8"));
  } catch (err) {
    throw new Error(
      `无法解析 Manifest JSON (${manifestPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const parsed = parseCognitiveAppManifestV1(rawJson);
  const warnings: string[] = [];
  const assets: {
    path: string;
    filePath: string;
    mimeType: string;
    byteLength: number;
    sha256: string;
  }[] = [];

  if (parsed.ui?.assets && parsed.ui.assets.length > 0) {
    for (const declared of parsed.ui.assets) {
      const candidates = [declared.path, join("ui", declared.path)];
      let resolvedFile: string | null = null;
      for (const relCandidate of candidates) {
        const clean = relCandidate.replace(/^\/+/, "");
        const absCandidate = resolve(absDir, clean);
        const relCheck = relative(absDir, absCandidate);
        if (
          relCheck &&
          !relCheck.startsWith("..") &&
          !isAbsolute(relCheck) &&
          existsSync(absCandidate) &&
          statSync(absCandidate).isFile()
        ) {
          resolvedFile = absCandidate;
          break;
        }
      }
      if (!resolvedFile) {
        resolvedFile = resolveInsideAppDir(absDir, declared.path);
      }
      const buf = readFileSync(resolvedFile);
      const actualSha = createHash("sha256").update(buf).digest("hex");
      if (buf.byteLength !== declared.byteLength) {
        throw new Error(
          `UI 资源 ${declared.path} 大小不匹配: 声明 ${declared.byteLength} 字节，实际 ${buf.byteLength} 字节。`,
        );
      }
      if (actualSha !== declared.sha256) {
        throw new Error(
          `UI 资源 ${declared.path} SHA-256 校验失败: 声明 ${declared.sha256}，实际 ${actualSha}。`,
        );
      }
      assets.push({
        path: declared.path,
        filePath: resolvedFile,
        mimeType: declared.mediaType,
        byteLength: buf.byteLength,
        sha256: actualSha,
      });
    }
  } else {
    const defaultUiIndex = join(absDir, "ui", "index.html");
    if (existsSync(defaultUiIndex) && statSync(defaultUiIndex).isFile()) {
      const buf = readFileSync(defaultUiIndex);
      assets.push({
        path: "ui/index.html",
        filePath: defaultUiIndex,
        mimeType: guessMimeType("ui/index.html"),
        byteLength: buf.byteLength,
        sha256: createHash("sha256").update(buf).digest("hex"),
      });
      warnings.push("manifest 未声明 ui.assets，已按默认发现 ui/index.html。");
    }
  }

  return {
    valid: true,
    dir: absDir,
    manifestPath,
    manifestSha256,
    format: parsed.format,
    appId: parsed.id,
    name: parsed.title,
    version: parsed.version,
    trustTier: parsed.trustTier ?? "connected",
    operationCount: parsed.operations.length,
    assets,
    warnings,
  };
}

/** Package a validated cognitive app directory into a deterministic .morphzapp.json bundle. */
export function packCognitiveAppDir(
  appDir: string,
  options?: { readonly outPath?: string },
): AppPackResult {
  const validation = validateCognitiveAppDir(appDir);
  const manifestRaw = JSON.parse(
    readFileSync(validation.manifestPath, "utf8"),
  ) as unknown;
  const packedAssets = validation.assets.map((asset) => {
    const buf = readFileSync(asset.filePath);
    return {
      path: asset.path,
      mimeType: asset.mimeType,
      byteLength: asset.byteLength,
      sha256: asset.sha256,
      contentBase64: buf.toString("base64"),
    };
  });
  const totalBytes = packedAssets.reduce((sum, a) => sum + a.byteLength, 0);
  const bundle = {
    format: "morphz-cognitive-app-package/v1" as const,
    appId: validation.appId,
    version: validation.version,
    trustTier: validation.trustTier,
    manifestSha256: validation.manifestSha256,
    manifest: manifestRaw,
    assets: packedAssets,
  };
  const serialized = `${JSON.stringify(bundle, null, 2)}\n`;
  const packageSha256 = createHash("sha256")
    .update(serialized, "utf8")
    .digest("hex");
  const outPath = resolve(
    options?.outPath ??
      join(validation.dir, `${validation.appId}-${validation.version}.morphzapp.json`),
  );
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, serialized, "utf8");
  return {
    outPath,
    appId: validation.appId,
    version: validation.version,
    packageSha256,
    assetCount: packedAssets.length,
    totalBytes,
  };
}

export async function runAppCommand(args: {
  readonly sub: string | undefined;
  readonly rest: readonly string[];
  readonly asJson: boolean;
  readonly outPath?: string;
  readonly entry?: string;
  readonly socketPath?: string;
  readonly endpoint?: string;
  readonly token?: string;
  readonly dryRun?: boolean;
  readonly stdout: Writable;
  readonly stderr: Writable;
}): Promise<number> {
  const targetDir = args.rest[0] ?? ".";
  if (args.sub === "validate") {
    const result = validateCognitiveAppDir(targetDir);
    if (args.asJson) {
      args.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      args.stdout.write(
        `验证通过: ${result.appId}@${result.version} (${result.format}, trustTier=${result.trustTier}, operations=${result.operationCount}, assets=${result.assets.length})\n`,
      );
      for (const w of result.warnings) {
        args.stdout.write(`注意: ${w}\n`);
      }
    }
    return 0;
  }

  if (args.sub === "pack") {
    const result = packCognitiveAppDir(targetDir, { outPath: args.outPath });
    if (args.asJson) {
      args.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      args.stdout.write(
        `打包完成: ${result.appId}@${result.version} -> ${result.outPath} (${result.assetCount} 个资源, ${result.totalBytes} 字节, sha256=${result.packageSha256.slice(0, 12)})\n`,
      );
    }
    return 0;
  }

  if (args.sub === "dev") {
    const validation = validateCognitiveAppDir(targetDir);
    const entryFile = resolve(
      validation.dir,
      args.entry ?? "service.mjs",
    );
    if (!existsSync(entryFile)) {
      throw new Error(`未找到开发入口脚本: ${entryFile}`);
    }
    const socketPath =
      args.socketPath ??
      join(tmpdir(), `morphz-dev-${validation.appId.replace(/[^a-z0-9._-]/gi, "_")}.sock`);
    const info = {
      mode: "dev",
      appId: validation.appId,
      version: validation.version,
      entryFile,
      socketPath,
    };
    if (args.dryRun) {
      args.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
      return 0;
    }
    args.stdout.write(
      `启动本地开发服务: ${validation.appId}@${validation.version} (${entryFile})\nUnix Socket: ${socketPath}\n`,
    );
    return await new Promise<number>((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, [entryFile, "--socket", socketPath], {
        cwd: validation.dir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.on("data", (chunk) => args.stdout.write(chunk));
      child.stderr?.on("data", (chunk) => args.stderr.write(chunk));
      const cleanup = () => {
        if (!child.killed) child.kill("SIGTERM");
      };
      process.once("SIGINT", cleanup);
      process.once("SIGTERM", cleanup);
      child.on("error", rejectExit);
      child.on("exit", (code) => {
        process.off("SIGINT", cleanup);
        process.off("SIGTERM", cleanup);
        resolveExit(code ?? 0);
      });
    });
  }

  if (args.sub === "install") {
    const pkgFile = resolve(targetDir);
    if (!existsSync(pkgFile)) {
      throw new Error(`未找到安装包文件: ${pkgFile}`);
    }
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as {
      format?: string;
      appId?: string;
      version?: string;
      manifest?: unknown;
      assets?: unknown[];
    };
    if (pkg.format !== "morphz-cognitive-app-package/v1" || !pkg.appId || !pkg.version) {
      throw new Error("安装包格式无效，需要 morphz-cognitive-app-package/v1。");
    }
    const endpoint = (args.endpoint ?? process.env.MORPHZ_ENDPOINT ?? "http://127.0.0.1:18804").replace(/\/+$/, "");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (args.token) headers.authorization = `Bearer ${args.token}`;
    const res = await fetch(`${endpoint}/api/platform/cognitive-app-sdk/package/install`, {
      method: "POST",
      headers,
      body: JSON.stringify(pkg),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`安装失败 (${res.status}): ${text}`);
    }
    const parsed = JSON.parse(text);
    if (args.asJson) {
      args.stdout.write(`${JSON.stringify(parsed, null, 2)}\n`);
    } else {
      args.stdout.write(`安装完成: ${pkg.appId}@${pkg.version} -> ${endpoint}\n`);
    }
    return 0;
  }

  throw new Error("用法: morphz app <validate|pack|install|dev> [dir|package] [--out <file>] [--endpoint <url>]");
}
