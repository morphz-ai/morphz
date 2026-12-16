import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { dataDirectory } from "../../../packages/application/src/paths.js";

export const cliConfigSchema = z.object({
  url: z.string().url().optional(),
  token: z.string().min(1).optional(),
  agentId: z.string().min(1).max(120).optional(),
  updatedAt: z.string().optional(),
});

export type CliConfig = z.infer<typeof cliConfigSchema>;

const localApiFileSchema = z.object({
  url: z.string().url(),
  pid: z.number().int().positive(),
  startedAt: z.string(),
});

export type LocalApiDiscovery =
  | {
      found: true;
      url: string;
      pid: number;
      startedAt: string;
      filePath: string;
    }
  | {
      found: false;
      stale: boolean;
      filePath: string;
      reason: string;
    };

export function cliConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.MORPHZ_CLI_CONFIG?.trim();
  if (custom) {
    if (!isAbsolute(custom)) {
      throw new Error("MORPHZ_CLI_CONFIG 必须是绝对路径。");
    }
    return custom;
  }
  return join(homedir(), ".morphz", "cli.json");
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的服务地址: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不支持的协议: ${parsed.protocol}`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function readCliConfig(env: NodeJS.ProcessEnv = process.env): CliConfig | null {
  const path = cliConfigPath(env);
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  return cliConfigSchema.parse(raw);
}

export function writeCliConfig(
  config: CliConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const path = cliConfigPath(env);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parsed = cliConfigSchema.parse({
    ...config,
    ...(config.url ? { url: normalizeServerUrl(config.url) } : {}),
    updatedAt: new Date().toISOString(),
  });
  const tmp = `${path}.${randomUUID()}`;
  writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(tmp, path);
  return path;
}

export function clearCliConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  const path = cliConfigPath(env);
  if (!existsSync(path)) return false;
  unlinkSync(path);
  return true;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    // EPERM means the process exists under another UID/security boundary.
    return code === "EPERM";
  }
}

function inspectLocalApiFile(filePath: string): LocalApiDiscovery {
  if (!existsSync(filePath)) {
    return {
      found: false,
      stale: false,
      filePath,
      reason: "未检测到正在运行的 Morphz 桌面端本地 API 网关。",
    };
  }
  let parsed: z.infer<typeof localApiFileSchema>;
  try {
    parsed = localApiFileSchema.parse(
      JSON.parse(readFileSync(filePath, "utf8")) as unknown,
    );
  } catch {
    return {
      found: false,
      stale: true,
      filePath,
      reason: "local-api.json 格式无效。",
    };
  }
  const url = new URL(parsed.url);
  if (
    url.protocol !== "http:" ||
    (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
  ) {
    return {
      found: false,
      stale: true,
      filePath,
      reason: "local-api.json 中的地址不是本机回环地址。",
    };
  }
  if (!isProcessAlive(parsed.pid)) {
    return {
      found: false,
      stale: true,
      filePath,
      reason: `local-api.json 对应的桌面进程 (${parsed.pid}) 已退出。`,
    };
  }
  return {
    found: true,
    url: normalizeServerUrl(parsed.url),
    pid: parsed.pid,
    startedAt: parsed.startedAt,
    filePath,
  };
}

export function discoverLocalApi(
  env: NodeJS.ProcessEnv = process.env,
): LocalApiDiscovery {
  const dir = dataDirectory(env);
  const primary = inspectLocalApiFile(join(dir, "local-api.json"));
  if (primary.found) return primary;

  if (
    env.MORPHZ_APP_DATA_DIR === undefined &&
    env.MORPHZWORK_DATA_DIR === undefined &&
    process.platform === "darwin"
  ) {
    const devFallback = inspectLocalApiFile(
      join(
        homedir(),
        "Library",
        "Application Support",
        "MorphzWork-development",
        "center",
        "local-api.json",
      ),
    );
    if (devFallback.found) return devFallback;
  }

  return primary;
}

export function resolveConnection(overrides?: {
  url?: string;
  token?: string;
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  requireToken?: boolean;
  allowPendingLocalApi?: boolean;
}): {
  url: string;
  token: string;
  agentId?: string;
  source: "override" | "env" | "config" | "local-api";
} {
  const env = overrides?.env ?? process.env;
  const saved = readCliConfig(env);
  const requireToken = overrides?.requireToken ?? true;

  const token =
    overrides?.token?.trim() || env.MORPHZ_TOKEN?.trim() || saved?.token?.trim() || "";
  if (requireToken && !token) {
    throw new Error(
      "缺少 API 令牌。请先运行 `morphz login --token <token>`，或设置 MORPHZ_TOKEN / --token。",
    );
  }

  const agentId =
    overrides?.agentId?.trim() ||
    env.MORPHZ_AGENT_ID?.trim() ||
    saved?.agentId?.trim() ||
    undefined;

  const explicitUrl = overrides?.url?.trim();
  if (explicitUrl) {
    return {
      url: normalizeServerUrl(explicitUrl),
      token,
      ...(agentId ? { agentId } : {}),
      source: "override",
    };
  }
  const envUrl = env.MORPHZ_URL?.trim();
  if (envUrl) {
    return {
      url: normalizeServerUrl(envUrl),
      token,
      ...(agentId ? { agentId } : {}),
      source: "env",
    };
  }
  if (saved?.url) {
    return {
      url: normalizeServerUrl(saved.url),
      token,
      ...(agentId ? { agentId } : {}),
      source: "config",
    };
  }

  const local = discoverLocalApi(env);
  if (local.found) {
    return {
      url: local.url,
      token,
      ...(agentId ? { agentId } : {}),
      source: "local-api",
    };
  }
  if (overrides?.allowPendingLocalApi) {
    return {
      url: "",
      token,
      ...(agentId ? { agentId } : {}),
      source: "local-api",
    };
  }
  throw new Error(
    `${local.reason} 请启动 Morphz 桌面端，或通过 --url / MORPHZ_URL 指定云端服务地址。`,
  );
}
