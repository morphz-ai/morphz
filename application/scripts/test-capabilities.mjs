import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeBinaryPath } from "./runtime-path.mjs";

const testsRoot = fileURLToPath(new URL("../tests/", import.meta.url));
const applicationRoot = resolve(testsRoot, "..");

// Basenames/tests-relative callers refer to this checkout's tests, never to a
// same-named file in another directory. Absolute Node event paths stay absolute.
function testFileIdentity(file) {
  if (typeof file !== "string" || !file) return null;
  const root = /^(?:\.[/\\])*tests[/\\]/.test(file)
    ? applicationRoot
    : testsRoot;
  return resolve(root, file);
}

// Explicit exceptions belong to a real test and capability, not a blanket skip
// count or title regexp. Any newly skipped test fails until its scope is reviewed.
const optionalTests = [
  [
    "cloud-artifact-host.test.ts",
    "云部署两个 Host 从同一私库和云 Store 读取阅读、图片与界面包原件",
    "s3",
  ],
  [
    "cloud-artifact-store.test.ts",
    "云 Store：两个 Host 共读原件、精确版本、备份恢复和损坏拒绝",
    "s3",
  ],
  [
    "cloud-deployment-backup.test.ts",
    "停写后的云部署关系库＋对象字节成套备份、隔离恢复、损坏及覆盖保护",
    "s3",
  ],
  [
    "nested-thread-activity-runtime.test.ts",
    "真实Rust父Thread派生两个child及孙Thread，主活动归组且子root可独立打开，四份步骤注解不串线",
    "runtime",
    "MORPHZ_NESTED_ACTIVITY_RUNTIME_E2E",
  ],
  [
    "profile-agent-update.test.ts",
    "real Rust Runtime HTTP: actual Agent tool persists Profile and next Thread Context uses name/personality; historical retry stays idempotent",
    "runtime",
    "MORPHZ_PROFILE_RUNTIME_E2E",
  ],
  [
    "composer-request-isolation.test.ts",
    "Web and Desktop share one Session and isolate composer choices and interruption",
    "runtime",
    "MORPHZ_COMPOSER_REQUEST_E2E",
  ],
  ...[
    "Browser Edge stages locally, survives a tab handoff, and transfers only after approval",
    "Browser Edge accepts dropped folders without uploading or enumerating them",
    "Browser is an ordinary selectable execution node with three named or branded profiles",
    "Browser Edge sends local PNG bytes as a model image and displays one copy action for local text",
    "Native Desktop stages an actual disk path, handles an offline node, and converts only after explicit upload",
  ].map((name) => [
    "browser-edge-actual-runtime.test.ts",
    name,
    "runtime",
    "MORPHZ_BROWSER_EDGE_E2E",
  ]),
  ...[
    "request_approval with network enabled",
    "full_access",
    "request_approval",
    "auto_review",
  ].map((profile) => [
    "browser-edge-network-actual-runtime.test.ts",
    `Browser HTTP uses the Runtime profile for ${profile}`,
    "runtime",
    "MORPHZ_BROWSER_EDGE_E2E",
  ]),
  [
    "host-tool-current-runtime.test.ts",
    "实际 Rust 请求只公布唯一 Host 定义，局部片段经真实 Job 保存且历史原文不变",
    "runtime",
    "MORPHZ_PROFILE_RUNTIME_E2E",
  ],
  [
    "cognitive-app-actual-runtime.test.ts",
    "actual Rust Runtime + independent packed author: Agent discovery, write, exact read and receipt recovery retain real provenance",
    "runtime",
    "MORPHZ_COGNITIVE_RUNTIME_E2E",
  ],
  [
    "cognitive-app-actual-runtime-sources.test.ts",
    "actual Rust scheduled task + infer: cognitive calls retain task-run source and original input provenance",
    "runtime",
    "MORPHZ_COGNITIVE_SOURCES_RUNTIME_E2E",
  ],
  [
    "cognitive-app-input-actual-runtime.test.ts",
    "actual Rust cognitive original locator: IO10 source, read-input and exact historical author version",
    "runtime",
    "MORPHZ_COGNITIVE_INPUT_RUNTIME_E2E",
  ],
  [
    "cognitive-app-input-actual-runtime.test.ts",
    "actual old-format Runtime rejects IO10 without downgrade or model work",
    "runtime",
    "MORPHZ_COGNITIVE_INPUT_RUNTIME_E2E",
  ],
  [
    "cognitive-app-application-actual-runtime.test.ts",
    "ACTUAL canonical Runtime explicit headless cognitive application activates installed Harness and preserves supplemented source",
    "runtime",
    "MORPHZ_COGNITIVE_APPLICATION_RUNTIME_E2E",
  ],
  [
    "cognitive-app-application-actual-runtime.test.ts",
    "ACTUAL canonical Runtime without IO11/12 registrations rejects explicit application without fallback",
    "runtime",
    "MORPHZ_COGNITIVE_APPLICATION_RUNTIME_E2E",
  ],
  [
    "host-tool-current-runtime.test.ts",
    "actual Runtime installs both exact Terminal descriptors and accepts unselected and selected inputs",
    "runtime",
    "MORPHZ_PROFILE_RUNTIME_E2E",
  ],
  [
    "infer-model-controls-runtime.test.ts",
      "actual local Host account deletion uses Runtime cleanup without model calls or Session changes and remains forbidden over HTTP",
    "runtime",
    "MORPHZ_RESPONSE_ANNOTATIONS_RUNTIME_E2E",
  ],
  [
    "infer-model-controls-runtime.test.ts",
    "actual Host inherited input follows a live Session switch only after the in-flight request, while an explicit task remains fixed",
    "runtime",
    "MORPHZ_RESPONSE_ANNOTATIONS_RUNTIME_E2E",
  ],
  [
    "infer-model-controls-runtime.test.ts",
    "actual Runtime keeps first-input overrides out of Session defaults and restores both fields on the next input",
    "runtime",
    "MORPHZ_RESPONSE_ANNOTATIONS_RUNTIME_E2E",
  ],
  [
    "infer-model-controls-runtime.test.ts",
    "actual Harness infer inherits task model controls through every physical request, without changing defaults or tools",
    "runtime",
    "MORPHZ_RESPONSE_ANNOTATIONS_RUNTIME_E2E",
  ],
  [
    "response-annotations-runtime.test.ts",
    "actual Runtime + Platform HTTP: two commands form one activity, three original model rounds, durable refresh and exact Job receipts",
    "runtime",
    "MORPHZ_RESPONSE_ANNOTATIONS_RUNTIME_E2E",
  ],
  [
    "response-annotations-runtime.test.ts",
    "actual Runtime + Platform HTTP: native bodies preserve protocol examples verbatim without repair",
    "runtime",
    "MORPHZ_RESPONSE_ANNOTATIONS_RUNTIME_E2E",
  ],
  [
    "response-annotations-runtime.test.ts",
    "actual Runtime setting: disabling during an active response preserves its contract, new input is off without annotations",
    "runtime",
    "MORPHZ_RESPONSE_ANNOTATIONS_RUNTIME_E2E",
  ],
  ...[
    "actual Runtime + Host: rejected empty wait is corrected once, delivered and never presented as a failed reply",
    "actual Runtime + Host history: terminal failure restores its exact cause without response captures or another infer",
    "actual Runtime + Host IO: late subscription restores the complete prefix, streams before completion and settles once",
  ].map((name) => [
    "response-annotations-runtime.test.ts",
    name,
    "runtime",
    "MORPHZ_RESPONSE_ANNOTATIONS_RUNTIME_E2E",
  ]),
  [
    "workspace-changes-actual-runtime.test.ts",
    "actual Rust Job commit wakes authorized Host SSE without the Host reconciliation ticker",
    "runtime",
    "MORPHZ_WORKSPACE_RUNTIME_E2E",
  ],
  [
    "exchange-read-receipts-mounted.test.ts",
    "native foreground/background activation preserves actual Conversation unread and both receipt event ledgers",
    "native-focus",
    "MORPHZ_TEST_NATIVE_FOCUS",
  ],
  [
    "desktop-bundle-native.test.ts",
    "fresh macOS vendor development bundle seals the actual engine and unchanged reopen preserves every signed byte",
    "darwin",
  ],
  [
    "desktop-bundle-native.test.ts",
    "fresh macOS unsigned development bundle seals the actual engine and unchanged reopen preserves every signed byte",
    "darwin",
  ],
  [
    "desktop-identity.test.ts",
    "Morphz 系统身份覆盖主程序和所有 Helper，保留启动配置且重复打包不改写",
    "darwin",
  ],
  [
    "desktop-identity.test.ts",
    "运行保护拒绝修改时，主程序、Helper 与旧 plist 都不产生半次迁移",
    "darwin",
  ],
  [
    "desktop-identity.test.ts",
    "共享 Electron 包不作为修改目标，Helper 冲突在所有写入之前拒绝",
    "darwin",
  ],
  [
    "reader.test.ts",
    "macOS 旧版 DOC / RTF 在有界 Worker 内只转换文字，不改写原文件",
    "darwin",
  ],
  [
    "managed-artifact-store-upgrade.test.ts",
    "受管 Store PostgreSQL：DB已提交而根标记发布失败，不开放业务，同一重开完成升级",
    "non-windows",
  ],
  [
    "agent-delegated-search-runtime.test.ts",
    "actual Runtime: a parent waits for its remaining search child and source revocation takes effect immediately",
    "runtime",
    "MORPHZ_DELEGATED_SEARCH_RUNTIME_E2E",
  ],
  [
    "agent-delegated-search-runtime.test.ts",
    "actual Runtime: search help reports only currently enabled sources",
    "runtime",
    "MORPHZ_DELEGATED_SEARCH_RUNTIME_E2E",
  ],
  [
    "channel-outbound-real-runtime.test.ts",
    "WX-FIX-1220 Suite B: 真实 Rust morphz 二进制（Desktop trusted-gateway 模式）+ 真实 Unix IPC + 合成中文 PDF 全链路实证",
    "runtime",
    "MORPHZ_CHANNEL_OUTBOUND_RUNTIME_E2E",
  ],
  [
    "wechat-interrupt.test.ts",
    "Real Rust Runtime E2E: WeChat voice-typo immediate interrupt (with owner global directory), /并行 concurrency, ambiguous /停止 refusal, targeted /停止, and post-completion silence",
    "runtime",
    "MORPHZ_CHANNEL_OUTBOUND_RUNTIME_E2E",
  ],
  [
    "agent-reader-import-runtime.test.ts",
    "actual Runtime: a personal Desktop input discovers and reads an authorized project publication",
    "runtime",
    "MORPHZ_READER_IMPORT_RUNTIME_E2E",
  ],
  [
    "directory-leases-runtime.test.ts",
    "Desktop submits two Runtime roots, Reader uses the live Job, removing one root preserves the other",
    "runtime",
    "MORPHZ_READER_IMPORT_RUNTIME_E2E",
  ],
  [
    "agent-reader-import-runtime.test.ts",
    "actual Runtime: a blank Sub Agent can read project books through Reader",
    "runtime",
    "MORPHZ_READER_IMPORT_RUNTIME_E2E",
  ],
  ...[
    ["attachment", "on"],
    ["workspace", "on"],
    ["workspace", "off"],
  ].map(([source, annotations]) => [
    "agent-reader-import-runtime.test.ts",
    source === "attachment"
      ? "actual Runtime: accepted attachment imports through Agent and retains stable tools"
      : `actual Runtime: ${source} imports with annotations ${annotations} through Agent and retains stable tools`,
    "runtime",
    "MORPHZ_READER_IMPORT_RUNTIME_E2E",
  ]),
].map(([file, name, capability, flag]) => ({ file, name, capability, flag }));

function existingExecutable(file) {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(
      file,
      process.platform === "win32" ? constants.F_OK : constants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

/** Resolve an already installed browser only. Never download or open a profile. */
export async function automaticTestBrowser(env = process.env) {
  if (env.MORPHZ_TEST_BROWSER_EXECUTABLE !== undefined) {
    if (
      !env.MORPHZ_TEST_BROWSER_EXECUTABLE.trim() ||
      !existingExecutable(env.MORPHZ_TEST_BROWSER_EXECUTABLE)
    )
      throw new Error("Configured test browser executable is unavailable.");
    return { ...env };
  }
  const { chromium } = await import("@playwright/test");
  const candidates = [chromium.executablePath()];
  const cache =
    env.PLAYWRIGHT_BROWSERS_PATH ||
    (process.platform === "darwin"
      ? join(homedir(), "Library", "Caches", "ms-playwright")
      : process.platform === "win32"
        ? join(env.LOCALAPPDATA || homedir(), "ms-playwright")
        : join(homedir(), ".cache", "ms-playwright"));
  if (existsSync(cache)) {
    for (const entry of readdirSync(cache)
      .filter((value) => value.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse())
      candidates.push(
        join(
          cache,
          entry,
          process.platform === "darwin"
            ? `chrome-headless-shell-mac-${process.arch === "arm64" ? "arm64" : "x64"}`
            : process.platform === "win32"
              ? "chrome-headless-shell-win64"
              : "chrome-headless-shell-linux64",
          process.platform === "win32"
            ? "chrome-headless-shell.exe"
            : "chrome-headless-shell",
        ),
      );
  }
  const executable = candidates.find(existingExecutable);
  return executable
    ? { ...env, MORPHZ_TEST_BROWSER_EXECUTABLE: executable }
    : { ...env };
}

/** Required capabilities cannot degrade into skip. Only selected integrations
 * require their flags; an unrelated test selection never starts a Runtime. */
export function testCapabilityPlan({
  env = process.env,
  files = null,
  platform = process.platform,
  binaryExists = existingExecutable,
} = {}) {
  const required = new Set(
    (env.MORPHZ_TEST_REQUIRED_CAPABILITIES || "postgres")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  required.add("postgres");
  for (const capability of required)
    if (!["postgres", "s3", "runtime", "native-focus"].includes(capability))
      throw new Error(`Unknown required test capability: ${capability}`);
  if (!env.MORPHZ_TEST_POSTGRES_URL?.trim())
    throw new Error(
      "PostgreSQL test preparation did not provide a connection.",
    );
  const selectedFiles =
    files === null ? null : new Set(files.map(testFileIdentity));
  const selected = optionalTests.filter(
    (test) =>
      selectedFiles === null || selectedFiles.has(join(testsRoot, test.file)),
  );
  const has = (capability) =>
    selected.some((test) => test.capability === capability);
  const browser = Boolean(
    env.MORPHZ_TEST_BROWSER_EXECUTABLE &&
    binaryExists(env.MORPHZ_TEST_BROWSER_EXECUTABLE),
  );
  const cloud = Boolean(
    env.MORPHZ_TEST_S3_ENDPOINT?.trim() &&
    env.MORPHZ_TEST_PG_DUMP &&
    binaryExists(env.MORPHZ_TEST_PG_DUMP) &&
    env.MORPHZ_TEST_PG_RESTORE &&
    binaryExists(env.MORPHZ_TEST_PG_RESTORE),
  );
  if (
    (required.has("s3") ||
      (has("s3") && env.MORPHZ_TEST_S3_ENDPOINT !== undefined)) &&
    !cloud
  )
    throw new Error(
      "S3 conformance requires its endpoint and existing pg_dump/pg_restore executables.",
    );
  const selectedRuntime = selected.filter(
    (test) => test.capability === "runtime",
  );
  if (required.has("runtime"))
    for (const test of selectedRuntime)
      if (env[test.flag] !== "1")
        throw new Error(
          `Selected Runtime integration requires ${test.flag}=1.`,
        );
  if (
    selectedRuntime.some((test) => env[test.flag] === "1") &&
    !binaryExists(runtimeBinaryPath(env))
  )
    throw new Error(
      "Selected Runtime integration requires the built test Runtime binary.",
    );
  if (
    required.has("native-focus") &&
    has("native-focus") &&
    env.MORPHZ_TEST_NATIVE_FOCUS !== "1"
  )
    throw new Error(
      "Native-focus conformance requires MORPHZ_TEST_NATIVE_FOCUS=1.",
    );
  if (has("native-focus") && env.MORPHZ_TEST_NATIVE_FOCUS === "1" && !browser)
    throw new Error(
      "Native-focus conformance requires an existing test browser executable.",
    );
  return {
    env,
    files: selectedFiles,
    platform,
    required,
    selected,
    browser,
    cloud,
  };
}

export function classifySkippedTest(data, plan) {
  const identity = testFileIdentity(data.file);
  const declaration = optionalTests.find(
    (test) =>
      join(testsRoot, test.file) === identity && test.name === data.name,
  );
  if (!declaration || (plan.files && !plan.files.has(identity)))
    throw new Error(`Unexpected skipped test: ${data.name}`);
  const { capability, flag } = declaration;
  let allowed = false;
  if (capability === "s3")
    allowed =
      !plan.required.has("s3") &&
      !plan.cloud &&
      plan.env.MORPHZ_TEST_S3_ENDPOINT === undefined;
  else if (capability === "runtime")
    allowed = !plan.required.has("runtime") && plan.env[flag] !== "1";
  else if (capability === "native-focus")
    allowed =
      !plan.required.has("native-focus") &&
      plan.env[flag] !== "1" &&
      plan.browser;
  else if (capability === "darwin") allowed = plan.platform !== "darwin";
  else if (capability === "non-windows") allowed = plan.platform === "win32";
  if (!allowed)
    throw new Error(`Required or prepared test was skipped: ${data.name}`);
  return {
    file: declaration.file,
    name: data.name,
    capability,
    reason:
      capability === "darwin" || capability === "non-windows"
        ? "platform-specific"
        : "explicit integration not enabled",
  };
}
