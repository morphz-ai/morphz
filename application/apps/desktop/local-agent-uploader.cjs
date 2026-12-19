const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const {
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} = require("node:fs");
const {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  stat,
  writeFile,
} = require("node:fs/promises");
const { hostname, tmpdir } = require("node:os");
const { basename, dirname, join } = require("node:path");
const { DatabaseSync, backup } = require("node:sqlite");

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const OPTIONAL_CENTER_DBS = [
  "workspace.sqlite",
  "reader.sqlite",
  "objects.sqlite",
  "script-studio.sqlite",
];

const ARTIFACT_SUBDIRS = [
  "message-attachments",
  "reader-originals",
  "objects-images",
  "profile-avatars",
  "ui-packages",
];

const MODEL_CONFIG_FILES = ["models.toml", "managed-secrets.json", ".env"];

function isSqliteSidecar(name) {
  return (
    name.endsWith("-wal") ||
    name.endsWith("-shm") ||
    name.endsWith("-journal")
  );
}

function isExcludedSubdirEntry(name) {
  if (!name || name === "." || name === "..") return true;
  if (name === ".DS_Store" || name.startsWith("._")) return true;
  if (name.startsWith(".tmp") || name.startsWith(".incomplete")) return true;
  if (isSqliteSidecar(name)) return true;
  if (name.endsWith(".bak") || name.includes(".before-")) return true;
  return false;
}

function resolveLocalAgentPaths(dataDir) {
  const cleanDir = String(dataDir ?? "").trim();
  if (!cleanDir) {
    throw new Error("dataDir is required");
  }
  const base = basename(cleanDir);
  const rootDir =
    base === "center" || base === "desktop" ? dirname(cleanDir) : cleanDir;
  const centerDir = base === "center" ? cleanDir : join(rootDir, "center");
  const primaryRuntimeDir = join(rootDir, "runtime");
  const fallbackRuntimeDir = join(centerDir, "managed-runtime");
  const runtimeDir = existsSync(primaryRuntimeDir)
    ? primaryRuntimeDir
    : existsSync(fallbackRuntimeDir)
      ? fallbackRuntimeDir
      : primaryRuntimeDir;
  return { rootDir, centerDir, runtimeDir };
}

function fileSizeWithSidecars(filePath) {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = `${filePath}${suffix}`;
    const info = lstatSync(p, { throwIfNoEntry: false });
    if (info && info.isFile() && !info.isSymbolicLink()) {
      total += info.size;
    }
  }
  return total;
}

function sumRegularDirectoryBytes(dirPath) {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (isExcludedSubdirEntry(entry.name)) continue;
    const full = join(dirPath, entry.name);
    const info = lstatSync(full, { throwIfNoEntry: false });
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      total += sumRegularDirectoryBytes(full);
    } else if (info.isFile()) {
      total += info.size;
    }
  }
  return total;
}

function stripLocalPathsFromMorphzToml(rawText) {
  const lines = String(rawText ?? "").split(/\r?\n/u);
  const sections = [];
  let current = { header: null, lines: [] };
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      sections.push(current);
      current = { header: trimmed, lines: [] };
      continue;
    }
    if (!trimmed || trimmed.startsWith("#")) {
      current.lines.push(line);
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
      const rhs = trimmed.slice(eqIdx + 1).trim();
      if (
        key === "artifact_dir" ||
        key === "workspace_root" ||
        key === "data_dir" ||
        key === "home_dir" ||
        /["'](?:\/Users\/|\/home\/|\/var\/|\/tmp\/|[A-Za-z]:\\)/u.test(rhs)
      ) {
        continue;
      }
    }
    current.lines.push(line);
  }
  sections.push(current);

  const outLines = [];
  for (const sec of sections) {
    const meaningful = sec.lines.filter((l) => {
      const t = l.trim();
      return Boolean(t) && !t.startsWith("#");
    });
    if (sec.header && meaningful.length === 0) continue;
    if (sec.header) outLines.push(sec.header);
    for (const l of sec.lines) {
      if (l.trim() || outLines.length > 0) outLines.push(l);
    }
  }
  const text = outLines.join("\n").trim();
  return text ? `${text}\n` : "";
}

function readReadOnlyRuntimeMetadata(runtimeSqlitePath, platformSqlitePath, runtimeJsonPath) {
  let namespace = null;
  let identityMode = null;
  if (existsSync(runtimeJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(runtimeJsonPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawNs = typeof parsed.namespace === "string" ? parsed.namespace.trim() : "";
        if (UUID_PATTERN.test(rawNs)) {
          namespace = rawNs.toLowerCase();
        }
        if (typeof parsed.identityMode === "string" && parsed.identityMode.trim()) {
          identityMode = parsed.identityMode.trim();
        }
      }
    } catch {
      // Handled by caller validation
    }
  }

  let runtimeMaxMigration = null;
  let guardValid = false;
  let minWriterVersion = null;
  const rtDb = new DatabaseSync(runtimeSqlitePath, { readOnly: true });
  try {
    const migRow = rtDb
      .prepare("SELECT MAX(version) AS v FROM schema_migrations")
      .get();
    if (migRow && typeof migRow.v === "string" && migRow.v.trim()) {
      runtimeMaxMigration = migRow.v.trim();
    }
    const guardRow = rtDb
      .prepare(
        "SELECT min_writer_version, manifest FROM morphz_session_io_guard WHERE singleton = 1",
      )
      .get();
    if (guardRow && Number.isInteger(Number(guardRow.min_writer_version))) {
      minWriterVersion = Number(guardRow.min_writer_version);
      const parsedTables = JSON.parse(String(guardRow.manifest || "[]"));
      guardValid = Array.isArray(parsedTables) && parsedTables.length > 0;
    }
  } finally {
    rtDb.close();
  }

  let ownerPrincipalId = null;
  let platformSchemaVersion = 0;
  let activeChannels = [];
  const pfDb = new DatabaseSync(platformSqlitePath, { readOnly: true });
  try {
    const userVerRow = pfDb.prepare("PRAGMA user_version").get();
    if (userVerRow) {
      const firstVal = Object.values(userVerRow)[0];
      if (typeof firstVal === "number") {
        platformSchemaVersion = firstVal;
      }
    }
    const ownerRow = pfDb
      .prepare(
        `SELECT runtime_principal_id AS pid
         FROM principal_identities
         WHERE subject_kind = 'owner' AND revoked_at IS NULL
         ORDER BY CASE WHEN provider_kind = 'local' THEN 0 ELSE 1 END, created_at ASC
         LIMIT 1`,
      )
      .get();
    if (ownerRow && typeof ownerRow.pid === "string" && ownerRow.pid.trim()) {
      ownerPrincipalId = ownerRow.pid.trim();
    }
    const chanRows = pfDb
      .prepare(
        `SELECT DISTINCT channel
         FROM channel_accounts
         WHERE deleted_at IS NULL AND status <> 'paused'`,
      )
      .all();
    activeChannels = chanRows
      .map((r) => (typeof r?.channel === "string" ? r.channel.trim() : ""))
      .filter(Boolean);
  } finally {
    pfDb.close();
  }

  return {
    namespace,
    identityMode,
    runtimeMaxMigration,
    minWriterVersion,
    guardValid,
    ownerPrincipalId,
    platformSchemaVersion,
    activeChannels,
  };
}

function preflightLocalAgentData(dataDir) {
  const { rootDir, centerDir, runtimeDir } = resolveLocalAgentPaths(dataDir);
  const runtimeSqlitePath = join(runtimeDir, "runtime.sqlite");
  const platformSqlitePath = join(centerDir, "platform.sqlite");
  const runtimeJsonPath = join(centerDir, "runtime.json");

  const defaultHostLabel = String(hostname() || "Mac").replace(/\.local$/u, "");
  const defaultTitle = `本机迁移 (${defaultHostLabel})`.slice(0, 120);

  if (!existsSync(runtimeSqlitePath) || !existsSync(platformSqlitePath)) {
    return {
      available: false,
      unavailableReason: "未在当前本机目录找到完整的 Morphz 本地数据库（runtime.sqlite / platform.sqlite）。",
      dataDir: rootDir,
      centerDir,
      runtimeDir,
      defaultTitle,
      breakdown: {
        conversationsAndMemoryBytes: 0,
        documentsAndWorkspaceBytes: 0,
        attachmentsBytes: 0,
        modelConfigBytes: 0,
        channelsBytes: 0,
        totalRawBytes: 0,
        estimatedArchiveBytes: 0,
      },
      hasModelConfig: false,
      hasChannels: false,
      activeChannelCount: 0,
      activeChannels: [],
      schemaInfo: null,
    };
  }

  const meta = readReadOnlyRuntimeMetadata(
    runtimeSqlitePath,
    platformSqlitePath,
    runtimeJsonPath,
  );

  if (!meta.namespace) {
    return {
      available: false,
      unavailableReason: "缺少或无效的 center/runtime.json namespace，无法保证云端会话身份一致。",
      dataDir: rootDir,
      centerDir,
      runtimeDir,
      defaultTitle,
      breakdown: {
        conversationsAndMemoryBytes: 0,
        documentsAndWorkspaceBytes: 0,
        attachmentsBytes: 0,
        modelConfigBytes: 0,
        channelsBytes: 0,
        totalRawBytes: 0,
        estimatedArchiveBytes: 0,
      },
      hasModelConfig: false,
      hasChannels: false,
      activeChannelCount: 0,
      activeChannels: [],
      schemaInfo: null,
    };
  }

  if (!meta.ownerPrincipalId) {
    return {
      available: false,
      unavailableReason: "未找到有效的 Owner Principal 身份记录（principal_identities）。",
      dataDir: rootDir,
      centerDir,
      runtimeDir,
      defaultTitle,
      breakdown: {
        conversationsAndMemoryBytes: 0,
        documentsAndWorkspaceBytes: 0,
        attachmentsBytes: 0,
        modelConfigBytes: 0,
        channelsBytes: 0,
        totalRawBytes: 0,
        estimatedArchiveBytes: 0,
      },
      hasModelConfig: false,
      hasChannels: false,
      activeChannelCount: 0,
      activeChannels: [],
      schemaInfo: null,
    };
  }

  if (!meta.guardValid) {
    return {
      available: false,
      unavailableReason: "runtime.sqlite 缺少有效的 morphz_session_io_guard 保护清单。",
      dataDir: rootDir,
      centerDir,
      runtimeDir,
      defaultTitle,
      breakdown: {
        conversationsAndMemoryBytes: 0,
        documentsAndWorkspaceBytes: 0,
        attachmentsBytes: 0,
        modelConfigBytes: 0,
        channelsBytes: 0,
        totalRawBytes: 0,
        estimatedArchiveBytes: 0,
      },
      hasModelConfig: false,
      hasChannels: false,
      activeChannelCount: 0,
      activeChannels: [],
      schemaInfo: null,
    };
  }

  const conversationsAndMemoryBytes = fileSizeWithSidecars(runtimeSqlitePath);

  let documentsAndWorkspaceBytes = fileSizeWithSidecars(platformSqlitePath);
  for (const name of OPTIONAL_CENTER_DBS) {
    documentsAndWorkspaceBytes += fileSizeWithSidecars(join(centerDir, name));
  }

  let attachmentsBytes = 0;
  for (const sub of ARTIFACT_SUBDIRS) {
    attachmentsBytes += sumRegularDirectoryBytes(join(centerDir, sub));
  }

  let modelConfigBytes = 0;
  let hasModelConfig = false;
  for (const file of MODEL_CONFIG_FILES) {
    const p = join(runtimeDir, file);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink()) {
      modelConfigBytes += st.size;
      hasModelConfig = true;
    }
  }

  const morphlinkDir = join(centerDir, "morphlink");
  const channelsBytes = sumRegularDirectoryBytes(morphlinkDir);
  const hasChannels = channelsBytes > 0 || meta.activeChannels.length > 0;

  let activeChannelCount = 0;
  const pfDb = new DatabaseSync(platformSqlitePath, { readOnly: true });
  try {
    const cntRow = pfDb
      .prepare(
        "SELECT COUNT(*) AS cnt FROM channel_accounts WHERE deleted_at IS NULL AND status <> 'paused'",
      )
      .get();
    activeChannelCount = Number(cntRow?.cnt ?? 0);
  } finally {
    pfDb.close();
  }

  const totalRawBytes =
    conversationsAndMemoryBytes +
    documentsAndWorkspaceBytes +
    attachmentsBytes +
    modelConfigBytes;
  const estimatedArchiveBytes = Math.max(
    1024,
    Math.round(
      conversationsAndMemoryBytes * 0.22 +
        documentsAndWorkspaceBytes * 0.3 +
        attachmentsBytes * 0.9 +
        modelConfigBytes * 0.5,
    ),
  );

  return {
    available: true,
    unavailableReason: null,
    dataDir: rootDir,
    centerDir,
    runtimeDir,
    defaultTitle,
    breakdown: {
      conversationsAndMemoryBytes,
      documentsAndWorkspaceBytes,
      attachmentsBytes,
      modelConfigBytes,
      channelsBytes,
      totalRawBytes,
      estimatedArchiveBytes,
    },
    hasModelConfig,
    hasChannels,
    activeChannelCount,
    activeChannels: meta.activeChannels,
    schemaInfo: {
      namespace: meta.namespace,
      ownerPrincipalId: meta.ownerPrincipalId,
      identityMode: meta.identityMode || "trusted_gateway",
      runtimeMaxMigration: meta.runtimeMaxMigration,
      platformSchemaVersion: meta.platformSchemaVersion,
    },
  };
}

async function hotBackupSqliteFile(srcPath, dstPath) {
  await mkdir(dirname(dstPath), { recursive: true, mode: 0o700 });
  const srcDb = new DatabaseSync(srcPath, { readOnly: true });
  try {
    try {
      srcDb.exec("PRAGMA busy_timeout = 5000;");
    } catch {
      // Ignore if pragma not permitted on read-only file
    }
    await backup(srcDb, dstPath);
  } finally {
    srcDb.close();
  }
  await chmod(dstPath, 0o600);
}

async function copyRegularDirectoryFiltered(srcDir, dstDir) {
  if (!existsSync(srcDir)) return;
  const entries = await readdir(srcDir, { withFileTypes: true });
  await mkdir(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    if (isExcludedSubdirEntry(entry.name)) continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    const info = lstatSync(srcPath, { throwIfNoEntry: false });
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await copyRegularDirectoryFiltered(srcPath, dstPath);
    } else if (info.isFile()) {
      if (entry.name.endsWith(".sqlite") || entry.name.endsWith(".db")) {
        await hotBackupSqliteFile(srcPath, dstPath);
      } else {
        await mkdir(dirname(dstPath), { recursive: true, mode: 0o700 });
        copyFileSync(srcPath, dstPath, constants.COPYFILE_EXCL);
        await chmod(dstPath, info.mode & 0o777);
      }
    }
  }
}

function sanitizeStagedRuntimeSqlite(stagedRuntimeSqlitePath) {
  const db = new DatabaseSync(stagedRuntimeSqlitePath);
  try {
    const guardRow = db
      .prepare("SELECT min_writer_version FROM morphz_session_io_guard WHERE singleton = 1")
      .get();
    const writerVer =
      guardRow && Number.isInteger(Number(guardRow.min_writer_version))
        ? Number(guardRow.min_writer_version)
        : 2;
    db.function("morphz_session_io_writer_version", () => writerVer);

    db.exec("UPDATE execution_nodes SET status = 'revoked' WHERE status <> 'revoked';");
    db.exec(
      "UPDATE execution_targets SET status = 'offline' WHERE kind IN ('in_process_local', 'managed_ssh') AND status <> 'offline';",
    );

    const chk = db.prepare("PRAGMA quick_check").get();
    const chkVal = chk ? String(Object.values(chk)[0]) : "";
    if (chkVal.toLowerCase() !== "ok") {
      throw new Error(`runtime_sqlite_integrity_failed: ${chkVal}`);
    }
    db.exec("PRAGMA journal_mode = DELETE;");
  } finally {
    db.close();
  }
}

function sanitizeStagedPlatformSqlite(stagedPlatformSqlitePath, includeChannels) {
  const db = new DatabaseSync(stagedPlatformSqlitePath);
  try {
    if (!includeChannels) {
      const nowIso = new Date().toISOString();
      db.prepare(
        `UPDATE channel_accounts
         SET status = 'paused', updated_at = ?, revision = revision + 1
         WHERE deleted_at IS NULL AND status <> 'paused'`,
      ).run(nowIso);
    }
    const chk = db.prepare("PRAGMA quick_check").get();
    const chkVal = chk ? String(Object.values(chk)[0]) : "";
    if (chkVal.toLowerCase() !== "ok") {
      throw new Error(`platform_sqlite_integrity_failed: ${chkVal}`);
    }
    db.exec("PRAGMA journal_mode = DELETE;");
  } finally {
    db.close();
  }
}

function sanitizeStagedWorkspaceSqlite(stagedWorkspaceSqlitePath, ownerPrincipalId) {
  if (!existsSync(stagedWorkspaceSqlitePath)) return;
  const db = new DatabaseSync(stagedWorkspaceSqlitePath);
  try {
    const tableColumns = (name) =>
      db
        .prepare(`PRAGMA table_info(${name})`)
        .all()
        .map((c) => c.name);
    const rsCols = tableColumns("runtime_state");
    const rsBodyCol = rsCols.includes("body") ? "body" : rsCols.includes("state_json") ? "state_json" : null;
    if (rsBodyCol) {
      const rows = db.prepare(`SELECT rowid AS rid, ${rsBodyCol} AS raw FROM runtime_state`).all();
      const upd = db.prepare(`UPDATE runtime_state SET ${rsBodyCol} = ? WHERE rowid = ?`);
      for (const row of rows) {
        if (typeof row.raw !== "string") continue;
        try {
          const parsed = JSON.parse(row.raw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            delete parsed.identityMode;
            parsed.endpoint = "http://127.0.0.1:18804";
            upd.run(JSON.stringify(parsed), row.rid);
          }
        } catch {
          // Skip unparseable rows
        }
      }
    }
    const sessCols = tableColumns("runtime_sessions");
    const sessBodyCol = sessCols.includes("body") ? "body" : sessCols.includes("session_json") ? "session_json" : null;
    if (sessBodyCol) {
      const rows = db.prepare(`SELECT rowid AS rid, ${sessBodyCol} AS raw FROM runtime_sessions`).all();
      const upd = db.prepare(`UPDATE runtime_sessions SET ${sessBodyCol} = ? WHERE rowid = ?`);
      const normalizedPrincipal = ownerPrincipalId || null;
      for (const row of rows) {
        if (typeof row.raw !== "string") continue;
        try {
          const parsed = JSON.parse(row.raw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const current =
              typeof parsed.runtimePrincipalId === "string"
                ? parsed.runtimePrincipalId.trim()
                : "";
            const isIndependentNonOwner =
              current.startsWith("morphz:family:") ||
              current.startsWith("morphz:ext:") ||
              current.startsWith("morphz:collab:") ||
              current.startsWith("morphz:group:");
            if (!isIndependentNonOwner) {
              parsed.runtimePrincipalId = normalizedPrincipal;
              upd.run(JSON.stringify(parsed), row.rid);
            }
          }
        } catch {
          // Skip unparseable rows
        }
      }
    }
    const chk = db.prepare("PRAGMA quick_check").get();
    const chkVal = chk ? String(Object.values(chk)[0]) : "";
    if (chkVal.toLowerCase() !== "ok") {
      throw new Error(`workspace_sqlite_integrity_failed: ${chkVal}`);
    }
    db.exec("PRAGMA journal_mode = DELETE;");
  } finally {
    db.close();
  }
}

async function computeSha256File(filePath, signal) {
  return await new Promise((resolveHash, rejectHash) => {
    if (signal?.aborted) {
      rejectHash(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    const onAbort = () => {
      stream.destroy(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      rejectHash(err);
    });
    stream.on("end", () => {
      signal?.removeEventListener("abort", onAbort);
      resolveHash(hash.digest("hex"));
    });
  });
}

function runTarGz(stageDir, bundlePath, signal) {
  return new Promise((resolveTar, rejectTar) => {
    if (signal?.aborted) {
      rejectTar(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const child = spawn("tar", ["-czf", bundlePath, "-C", stageDir, "."], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (d) => {
      if (stderr.length < 4096) stderr += String(d);
    });
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {}
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      rejectTar(err);
    });
    child.once("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        rejectTar(Object.assign(new Error("aborted"), { name: "AbortError" }));
        return;
      }
      if (code !== 0) {
        rejectTar(new Error(`tar_failed (code=${code}): ${stderr.trim()}`));
        return;
      }
      resolveTar();
    });
  });
}

async function stageAndPackLocalAgentBundle({
  dataDir,
  includeModelConfig = true,
  includeChannels = false,
  workDir: explicitWorkDir,
  onProgress,
  signal,
}) {
  const preflight = preflightLocalAgentData(dataDir);
  if (!preflight.available || !preflight.schemaInfo) {
    throw new Error(preflight.unavailableReason || "本机 Agent 数据不可用。");
  }

  const workDir = explicitWorkDir || (await mkdtemp(join(tmpdir(), "morphz-local-export-")));
  const stageDir = join(workDir, "stage");
  const stagedRuntimeDir = join(stageDir, "runtime");
  const stagedAppDir = join(stageDir, "app");
  const bundlePath = join(workDir, "bundle.tar.gz");

  try {
    onProgress?.({ stage: "snapshotting", pct: 2 });
    await mkdir(stagedRuntimeDir, { recursive: true, mode: 0o700 });
    await mkdir(stagedAppDir, { recursive: true, mode: 0o700 });

    const srcRuntimeSqlite = join(preflight.runtimeDir, "runtime.sqlite");
    const dstRuntimeSqlite = join(stagedRuntimeDir, "runtime.sqlite");
    await hotBackupSqliteFile(srcRuntimeSqlite, dstRuntimeSqlite);
    onProgress?.({ stage: "snapshotting", pct: 40 });

    const srcPlatformSqlite = join(preflight.centerDir, "platform.sqlite");
    const dstPlatformSqlite = join(stagedAppDir, "platform.sqlite");
    await hotBackupSqliteFile(srcPlatformSqlite, dstPlatformSqlite);

    for (const dbName of OPTIONAL_CENTER_DBS) {
      if (signal?.aborted) {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      const srcOpt = join(preflight.centerDir, dbName);
      if (existsSync(srcOpt)) {
        await hotBackupSqliteFile(srcOpt, join(stagedAppDir, dbName));
      }
    }
    onProgress?.({ stage: "snapshotting", pct: 65 });

    const srcMorphzToml = join(preflight.runtimeDir, "morphz.toml");
    if (existsSync(srcMorphzToml)) {
      const cleanedToml = stripLocalPathsFromMorphzToml(readFileSync(srcMorphzToml, "utf8"));
      if (cleanedToml) {
        await writeFile(join(stagedRuntimeDir, "morphz.toml"), cleanedToml, { mode: 0o600 });
      }
    }

    if (includeModelConfig) {
      for (const file of MODEL_CONFIG_FILES) {
        const src = join(preflight.runtimeDir, file);
        const info = lstatSync(src, { throwIfNoEntry: false });
        if (info && info.isFile() && !info.isSymbolicLink()) {
          const dst = join(stagedRuntimeDir, file);
          copyFileSync(src, dst, constants.COPYFILE_EXCL);
          await chmod(dst, 0o600);
        }
      }
    }

    const appInstancesPath = join(preflight.centerDir, "application-instances.json");
    const appInstancesInfo = lstatSync(appInstancesPath, { throwIfNoEntry: false });
    if (appInstancesInfo && appInstancesInfo.isFile() && !appInstancesInfo.isSymbolicLink()) {
      const dst = join(stagedAppDir, "application-instances.json");
      copyFileSync(appInstancesPath, dst, constants.COPYFILE_EXCL);
      await chmod(dst, 0o600);
    }

    for (const sub of ARTIFACT_SUBDIRS) {
      if (signal?.aborted) {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      const srcSub = join(preflight.centerDir, sub);
      if (existsSync(srcSub)) {
        await copyRegularDirectoryFiltered(srcSub, join(stagedAppDir, sub));
      }
    }

    if (includeChannels) {
      const srcMorphlink = join(preflight.centerDir, "morphlink");
      if (existsSync(srcMorphlink)) {
        await copyRegularDirectoryFiltered(srcMorphlink, join(stagedAppDir, "morphlink"));
      }
    }
    onProgress?.({ stage: "snapshotting", pct: 85 });

    sanitizeStagedRuntimeSqlite(dstRuntimeSqlite);
    sanitizeStagedPlatformSqlite(dstPlatformSqlite, includeChannels);
    sanitizeStagedWorkspaceSqlite(
      join(stagedAppDir, "workspace.sqlite"),
      preflight.schemaInfo.ownerPrincipalId,
    );

    // Ensure no SQLite sidecar files remain in stage before archiving
    for (const dir of [stagedRuntimeDir, stagedAppDir]) {
      const items = await readdir(dir);
      for (const item of items) {
        if (isSqliteSidecar(item)) {
          await rm(join(dir, item), { force: true });
        }
      }
    }

    const importMeta = {
      manifestVersion: 1,
      namespace: preflight.schemaInfo.namespace,
      ownerPrincipalId: preflight.schemaInfo.ownerPrincipalId,
      identityMode: preflight.schemaInfo.identityMode,
      sourcePlatform: process.platform,
      runtimeMaxMigration: preflight.schemaInfo.runtimeMaxMigration,
      platformSchemaVersion: preflight.schemaInfo.platformSchemaVersion,
      includeModelConfig: Boolean(includeModelConfig),
      includeChannels: Boolean(includeChannels),
      exportedAt: new Date().toISOString(),
    };
    await writeFile(join(stageDir, "import-meta.json"), `${JSON.stringify(importMeta, null, 2)}\n`, {
      mode: 0o600,
    });
    onProgress?.({ stage: "compressing", pct: 10 });

    await runTarGz(stageDir, bundlePath, signal);
    await rm(stageDir, { recursive: true, force: true });
    onProgress?.({ stage: "compressing", pct: 90 });

    const bundleStat = await stat(bundlePath);
    const bundleSha256 = await computeSha256File(bundlePath, signal);
    onProgress?.({ stage: "compressing", pct: 100 });

    return {
      workDir,
      bundlePath,
      bundleSizeBytes: bundleStat.size,
      bundleSha256,
      schemaInfo: preflight.schemaInfo,
      cleanup: async () => {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      },
    };
  } catch (err) {
    if (!explicitWorkDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }
}

function delayAbortable(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
  }
  return new Promise((resolveDelay, rejectDelay) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveDelay();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectDelay(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function uploadMultipartBundle({
  bundlePath,
  bundleSizeBytes,
  partSizeBytes,
  presignedParts,
  concurrency = 3,
  fetchImpl = fetch,
  onProgress,
  signal,
}) {
  const fh = await open(bundlePath, "r");
  const sortedParts = [...presignedParts].sort((a, b) => a.partNumber - b.partNumber);
  const results = new Array(sortedParts.length);
  const startMs = Date.now();
  let uploadedBytes = 0;
  let completedParts = 0;
  let cursor = 0;

  const workerCount = Math.max(1, Math.min(concurrency, sortedParts.length));

  async function uploadSinglePart(index) {
    const part = sortedParts[index];
    const offset = (part.partNumber - 1) * partSizeBytes;
    const len = Math.max(0, Math.min(partSizeBytes, bundleSizeBytes - offset));
    const buf = Buffer.allocUnsafe(len);
    let totalRead = 0;
    while (totalRead < len) {
      const { bytesRead } = await fh.read(buf, totalRead, len - totalRead, offset + totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    const bodySlice = buf.subarray(0, totalRead);

    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (signal?.aborted) {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      try {
        const res = await fetchImpl(part.url, {
          method: "PUT",
          body: bodySlice,
          signal,
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          const retryable = res.status >= 500 || res.status === 429;
          if (retryable && attempt < 3) {
            await delayAbortable(300 * attempt * attempt, signal);
            continue;
          }
          throw new Error(`分片 ${part.partNumber} 上传失败（HTTP ${res.status}）${detail ? `: ${detail.slice(0, 160)}` : ""}`);
        }
        const etag = res.headers.get("etag") || res.headers.get("ETag");
        if (!etag) {
          throw new Error(`分片 ${part.partNumber} 上传成功但缺少 ETag 响应头。`);
        }
        results[index] = { partNumber: part.partNumber, etag };
        uploadedBytes += totalRead;
        completedParts += 1;
        const elapsedSec = Math.max(0.05, (Date.now() - startMs) / 1000);
        const speedBytesPerSec = uploadedBytes / elapsedSec;
        const remaining = Math.max(0, bundleSizeBytes - uploadedBytes);
        const etaSeconds =
          speedBytesPerSec > 0 ? Math.ceil(remaining / speedBytesPerSec) : null;
        onProgress?.({
          uploadedBytes,
          totalBytes: bundleSizeBytes,
          completedParts,
          totalParts: sortedParts.length,
          speedBytesPerSec,
          etaSeconds,
        });
        return;
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError") throw err;
        lastErr = err;
        if (attempt < 3) {
          await delayAbortable(300 * attempt * attempt, signal);
        }
      }
    }
    throw lastErr || new Error(`分片 ${part.partNumber} 上传失败。`);
  }

  try {
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (;;) {
          if (signal?.aborted) {
            throw Object.assign(new Error("aborted"), { name: "AbortError" });
          }
          const idx = cursor;
          cursor += 1;
          if (idx >= sortedParts.length) break;
          await uploadSinglePart(idx);
        }
      }),
    );
    return results;
  } finally {
    await fh.close().catch(() => {});
  }
}

class LocalAgentUploadManager {
  constructor(options) {
    this.dataDir = options.dataDir;
    this.cloudSession = options.cloudSession;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.directFetch = options.directFetch ?? fetch;
    this.onStateChanged = options.onStateChanged ?? (() => {});
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this._listeners = new Set();
    this._abortController = null;
    this._activeImportId = null;
    this._activeAccountId = null;
    this._state = this._idleState();
  }

  subscribe(listener) {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  _idleState() {
    return {
      uploading: false,
      uploadId: null,
      agentId: null,
      mode: null,
      title: null,
      stage: "idle",
      progressPct: 0,
      uploadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      etaSeconds: null,
      errorCode: null,
      errorMessage: null,
      rolledBack: false,
      agent: null,
    };
  }

  getState() {
    return { ...this._state };
  }

  _updateState(patch) {
    this._state = { ...this._state, ...patch };
    const snap = this.getState();
    try {
      this.onStateChanged(snap);
    } catch {}
    for (const listener of this._listeners) {
      try {
        listener(snap);
      } catch {}
    }
    return snap;
  }

  preflight() {
    return preflightLocalAgentData(this.dataDir);
  }

  async startUpload({
    mode = "create",
    targetAgentId = null,
    title = "",
    provider = undefined,
    region = undefined,
    includeModelConfig = true,
    includeChannels = false,
    accountId = null,
  } = {}) {
    if (this._state.uploading) {
      throw new Error("当前已有正在进行的上传任务，请等待完成或先取消。");
    }
    const targetAccountId = accountId || this.cloudSession.getActiveAccountId();
    if (!targetAccountId || !this.cloudSession.getToken(targetAccountId)) {
      throw new Error("请先登录云端账号后再上传本机 Agent。");
    }

    const controller = new AbortController();
    this._abortController = controller;
    this._activeImportId = null;
    this._activeAccountId = targetAccountId;

    this._updateState({
      ...this._idleState(),
      uploading: true,
      mode,
      title: title || null,
      agentId: targetAgentId || null,
      stage: "snapshotting",
      progressPct: 2,
    });

    const authedFetch = this.cloudSession.createAuthedFetch(
      this.fetchImpl,
      targetAccountId,
    );
    const workspaceOrigin = this.cloudSession.workspaceOrigin;

    let packed = null;
    try {
      packed = await stageAndPackLocalAgentBundle({
        dataDir: this.dataDir,
        includeModelConfig,
        includeChannels,
        signal: controller.signal,
        onProgress: ({ stage, pct }) => {
          if (stage === "snapshotting") {
            this._updateState({
              stage: "snapshotting",
              progressPct: 2 + Math.round((pct / 100) * 13),
            });
          } else if (stage === "compressing") {
            this._updateState({
              stage: "compressing",
              progressPct: 15 + Math.round((pct / 100) * 10),
            });
          }
        },
      });

      this._updateState({
        stage: "preparing",
        progressPct: 26,
        totalBytes: packed.bundleSizeBytes,
      });

      const prepRes = await authedFetch(`${workspaceOrigin}/api/cloud/agents/import/prepare`, {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode,
          ...(mode === "overwrite" && targetAgentId ? { targetAgentId } : {}),
          ...(title ? { title } : {}),
          ...(provider ? { provider } : {}),
          ...(region ? { region } : {}),
          expectedBundleSizeBytes: packed.bundleSizeBytes,
          bundleSha256: packed.bundleSha256,
          schemaInfo: packed.schemaInfo,
        }),
      });
      if (!prepRes.ok) {
        const errBody = await prepRes.json().catch(() => ({}));
        const code = errBody?.error?.code || "import_prepare_failed";
        const msg = errBody?.error?.message || `准备上传失败（HTTP ${prepRes.status}）`;
        const err = new Error(msg);
        err.code = code;
        throw err;
      }
      const prepared = await prepRes.json();
      this._activeImportId = prepared.importId;
      this._updateState({
        uploadId: prepared.importId,
        agentId: prepared.agentId,
        stage: "uploading_parts",
        progressPct: 28,
        totalBytes: packed.bundleSizeBytes,
      });

      const parts = await uploadMultipartBundle({
        bundlePath: packed.bundlePath,
        bundleSizeBytes: packed.bundleSizeBytes,
        partSizeBytes: prepared.partSizeBytes,
        presignedParts: prepared.presignedParts,
        fetchImpl: this.directFetch,
        signal: controller.signal,
        onProgress: ({ uploadedBytes, totalBytes, speedBytesPerSec, etaSeconds }) => {
          const ratio = totalBytes > 0 ? uploadedBytes / totalBytes : 0;
          this._updateState({
            stage: "uploading_parts",
            uploadedBytes,
            totalBytes,
            speedBytesPerSec,
            etaSeconds,
            progressPct: 28 + Math.round(ratio * 52),
          });
        },
      });

      const bundleSha256 = packed.bundleSha256;
      await packed.cleanup();
      packed = null;

      this._updateState({
        stage: "committing",
        progressPct: 82,
        etaSeconds: null,
      });

      const commitRes = await authedFetch(
        `${workspaceOrigin}/api/cloud/agents/import/${encodeURIComponent(prepared.importId)}/commit`,
        {
          method: "POST",
          credentials: "omit",
          redirect: "error",
          signal: controller.signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ parts, bundleSha256 }),
        },
      );
      if (!commitRes.ok) {
        const errBody = await commitRes.json().catch(() => ({}));
        const code = errBody?.error?.code || "import_commit_failed";
        const msg = errBody?.error?.message || `提交导入任务失败（HTTP ${commitRes.status}）`;
        const err = new Error(msg);
        err.code = code;
        throw err;
      }

      for (;;) {
        if (controller.signal.aborted) {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }
        const stRes = await authedFetch(
          `${workspaceOrigin}/api/cloud/agents/import/${encodeURIComponent(prepared.importId)}`,
          {
            method: "GET",
            credentials: "omit",
            redirect: "error",
            signal: controller.signal,
          },
        );
        if (!stRes.ok) {
          const errBody = await stRes.json().catch(() => ({}));
          const msg = errBody?.error?.message || `查询导入进度失败（HTTP ${stRes.status}）`;
          const err = new Error(msg);
          err.code = errBody?.error?.code || "import_status_failed";
          throw err;
        }
        const st = await stRes.json();
        if (st.stage === "ready") {
          this._activeImportId = null;
          return this._updateState({
            uploading: false,
            stage: "ready",
            progressPct: 100,
            agent: st.agent ?? null,
            rolledBack: Boolean(st.rolledBack),
          });
        }
        if (st.stage === "failed" || st.stage === "aborted") {
          this._activeImportId = null;
          return this._updateState({
            uploading: false,
            stage: st.stage,
            errorCode: st.errorCode ?? "import_failed",
            errorMessage: st.errorMessage ?? "云端导入失败。",
            rolledBack: Boolean(st.rolledBack),
          });
        }

        const serverPct = Number(st.progressPct ?? 0);
        this._updateState({
          stage: st.stage,
          progressPct: Math.max(82, Math.min(99, 82 + Math.round((serverPct / 100) * 17))),
        });

        await delayAbortable(this.pollIntervalMs, controller.signal);
      }
    } catch (err) {
      if (err?.name === "AbortError" || controller.signal.aborted) {
        return this._updateState({
          uploading: false,
          stage: "aborted",
          errorCode: "aborted",
          errorMessage: "上传已取消。",
        });
      }
      return this._updateState({
        uploading: false,
        stage: "failed",
        errorCode: err?.code || "upload_failed",
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (packed) {
        await packed.cleanup().catch(() => {});
      }
      if (this._abortController === controller) {
        this._abortController = null;
      }
    }
  }

  async cancelUpload() {
    const controller = this._abortController;
    const importId = this._activeImportId;
    const accountId = this._activeAccountId;
    this._activeImportId = null;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    if (importId && accountId && this.cloudSession.getToken(accountId)) {
      try {
        const authedFetch = this.cloudSession.createAuthedFetch(this.fetchImpl, accountId);
        await authedFetch(
          `${this.cloudSession.workspaceOrigin}/api/cloud/agents/import/${encodeURIComponent(importId)}/abort`,
          {
            method: "POST",
            credentials: "omit",
            redirect: "error",
          },
        );
      } catch {}
    }
    return this._updateState({
      uploading: false,
      stage: "aborted",
      errorCode: "aborted",
      errorMessage: "上传已取消。",
    });
  }
}

module.exports = {
  LocalAgentUploadManager,
  preflightLocalAgentData,
  resolveLocalAgentPaths,
  sanitizeStagedWorkspaceSqlite,
  stageAndPackLocalAgentBundle,
  stripLocalPathsFromMorphzToml,
  uploadMultipartBundle,
};
