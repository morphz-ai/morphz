import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { testCapabilityPlan } from "../../application/scripts/test-capabilities.mjs";
import {
  cognitiveRuntimeEnvironment,
  cognitiveRuntimeFiles,
} from "../../application/scripts/ci-cognitive-runtime.mjs";

const workflow = readFileSync(
  new URL("../../.github/workflows/application.yml", import.meta.url),
  "utf8",
);
const linuxNodeTest = "bash ../scripts/run-ci-xvfb.sh 1280x1024x24 npm test";
// Read the authoritative test catalog without connecting to a database,
// starting a Runtime or treating an installed local binary as CI evidence.
const cases = testCapabilityPlan({
  env: {
    MORPHZ_TEST_POSTGRES_URL: "postgresql://catalog.invalid/not-connected",
  },
  binaryExists: () => true,
}).selected.filter((entry) => entry.capability === "runtime");

function jobSource(source, name) {
  const header = `\n  ${name}:\n`;
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `missing ${name} job`);
  const tail = source.slice(start + header.length);
  const next = tail.search(/^  [a-z][a-z0-9-]*:\s*$/m);
  return next === -1 ? tail : tail.slice(0, next);
}

function verifyTimingStability(source) {
  const job = jobSource(source, "linux-native-regressions");
  assert.match(job, /^    timeout-minutes: 35$/m, "the runner budget includes cold browser setup");
  const step = job.split("\n      - ").find(part => part.includes("name: Require five consecutive timing and healthy-idle passes without retries"));
  assert.ok(step, "mandatory timing stability step");
  for (const file of ["tests/conversation-performance.spec.ts", "tests/platform-history-cache.spec.ts", "tests/search-panel.spec.ts", "tests/exchange-controller.spec.ts"])
    assert.ok(step.includes(`            ${file} \\\n`), `complete ${file} must be repeated`);
  assert.match(step, /--repeat-each=5 --forbid-only/);
  assert.doesNotMatch(step, /--grep|--shard|--retries|continue-on-error|\bif:|\|\|/);
}

function verifyHarnessStackStability(source) {
  const job = jobSource(source, "runtime-admission");
  const steps = job.split("\n      - ");
  const inventory = steps.findIndex(part => part.includes("name: Run the complete Runtime library inventory through the installed implementation"));
  const repeated = steps.findIndex(part => part.includes("name: Require five Harness root passes on the default 2 MiB test stack"));
  assert.ok(inventory >= 0 && repeated > inventory, "stack repetition supplements the complete inventory");
  const step = steps[repeated];
  assert.match(step, /shell: bash/);
  assert.match(step, /for round in 1 2 3 4 5; do/);
  assert.match(step, /RUST_MIN_STACK=2097152 \/usr\/local\/libexec\/morphz-runtime-ci\/lib/);
  assert.match(step, /runtime::tests::scheduler_and_harnesses::bound_runtime_harness_returns_without_a_model_rewrite_or_goal_completion/);
  assert.match(step, /--exact --test-threads=1/);
  assert.doesNotMatch(step, /continue-on-error|\bif:|\|\||--ignored|\buntil\b/);
}

function verifyNotesGuiStability(source) {
  const triggers = source.slice(0, source.indexOf("\npermissions:"));
  for (const path of [
    "application/tests/cognitive-notes-gui-package.test.ts",
    "application/tests/fixtures/cognitive-notes-gui-package.ts",
    "application/tests/connection-read-diagnostics-mounted.test.ts",
  ]) assert.ok(triggers.includes(`      - ${path}\n`), `${path} must trigger stability checks`);
  const job = jobSource(source, "macos-arm-regressions");
  assert.match(job, /^    runs-on: macos-26$/m);
  assert.equal(source.match(/^    runs-on: macos-26$/gm)?.length, 1);
  assert.match(job, /run: test "\$\(uname -m\)" = arm64/);
  assert.match(job, /^    timeout-minutes: 35$/m);
  assert.equal(job.match(/run: npm run build\n/g)?.length, 1);
  const steps = job.split("\n      - ");
  const build = steps.findIndex(part => part.includes("run: npm run build"));
  let previous = build;
  for (const command of [
    "node --test ../scripts/tests/application-reader-ocr-smoke.test.mjs",
    'node scripts/reader-ocr-model-fixture.mjs "$RUNNER_TEMP/reader-ocr-models" --download',
    'npm run test:reader-ocr -- "$RUNNER_TEMP/reader-ocr-models"',
    'npm run test:reader-stability -- "$RUNNER_TEMP/reader-ocr-models"',
  ]) {
    const index = steps.findIndex(part => part.trimEnd().endsWith(`run: ${command}`));
    assert.ok(index > previous, `run ${command} in order on this ARM runner`);
    assert.doesNotMatch(steps[index], /continue-on-error|\bif:|\|\|/);
    previous = index;
  }
  const evidence = steps.findIndex(part => part.includes("name: isolated-reader-regressions"));
  assert.ok(evidence > previous);
  assert.match(steps[evidence], /if: always\(\)/);
  const startup = steps.findIndex(part => part.includes("name: Require real startup WebGL on the native macOS driver"));
  assert.ok(startup > evidence);
  assert.match(steps[startup], /MORPHZ_TEST_STARTUP_WEBGL: native/);
  assert.match(steps[startup], /run: npm test -- --test-concurrency=1 tests\/startup-butterfly\.test\.ts\s*$/);
  assert.doesNotMatch(steps[startup], /--test-name-pattern|--grep|--retries|continue-on-error|\bif:|\|\|/);
  const prepare = steps.findIndex(part => part.includes("name: Prepare exact independent author dependencies for early GUI stability"));
  const repeated = steps.findIndex(part => part.includes("name: Require five complete Notes GUI and connection resize passes without retries"));
  assert.ok(prepare > startup && repeated > prepare);
  assert.match(steps[prepare], /scripts\/prepare-cognitive-author-dependencies\.ts/);
  assert.match(steps[repeated], /for round in 1 2 3 4 5; do/);
  assert.match(steps[repeated], /npm test -- --test-concurrency=1 tests\/cognitive-notes-gui-package\.test\.ts/);
  assert.match(steps[repeated], /tests\/connection-read-diagnostics-mounted\.test\.ts/);
  assert.doesNotMatch(steps[repeated], /--test-name-pattern|--grep|--retries|continue-on-error|\bif:|\|\||\buntil\b/);
  const mounts = steps.findIndex(part => part.includes("name: Check actual iframe and application mounts with bounded diagnosis"));
  const sidebar = steps.findIndex(part => part.includes("npx playwright test tests/sidebar-resize.spec.ts"));
  assert.ok(mounts > repeated && sidebar > mounts);
  assert.match(steps[mounts], /MORPHZ_TEST_DIAGNOSE_MANAGER_REPLACEMENT: "1"/);
  for (const file of [
    "application-compose-race", "task-run-panel-mounted", "cognitive-app-manager-mounted",
    "control-role-mounted", "workspace-navigation-app-mounted", "workspace-navigation-host",
    "cognitive-browser-channel", "continuation", "http", "runtime-listener-fixture",
  ]) {
    assert.ok(steps[mounts].split("\n").some(line => line.trim() === `tests/${file}.test.ts`),
      `keep the original ${file} suite`);
  }
  assert.doesNotMatch(steps[mounts], /--test-name-pattern|--grep|--retries|continue-on-error|\bif:|\|\|/);
  assert.match(steps[sidebar], /真实 Electron 图标栏隐藏再恢复与刷新保持80，Mac系统按钮安全区和宿主工具仍可用\$' --forbid-only/);
  assert.doesNotMatch(steps[sidebar], /--retries|continue-on-error|\bif:|\|\|/);
}

test("one Apple Silicon runner keeps the full Reader, five Notes GUI repetitions, and native inventory", () => {
  const source = readFileSync(new URL("../../.github/workflows/application-native-regressions.yml", import.meta.url), "utf8");
  verifyNotesGuiStability(source);
  const guiJob = jobSource(source, "macos-arm-regressions");
  for (const changed of [
    source + "\n  second-arm-job:\n    runs-on: macos-26\n",
    source.replaceAll("runs-on: macos-26\n", "runs-on: macos-26-intel\n"),
    source.replace(guiJob, guiJob.replace('test "$(uname -m)" = arm64', "true")),
    source.replace(guiJob, guiJob.replace('npm run test:reader-ocr -- "$RUNNER_TEMP/reader-ocr-models"', "true")),
    source.replace(guiJob, guiJob.replace('npm run test:reader-stability -- "$RUNNER_TEMP/reader-ocr-models"', "true")),
    source.replace(guiJob, guiJob.replace("MORPHZ_TEST_STARTUP_WEBGL: native", "MORPHZ_TEST_STARTUP_WEBGL: software")),
    source.replace(guiJob, guiJob.replace("tests/startup-butterfly.test.ts", "--test-name-pattern=fast")),
    source.replace(guiJob, guiJob.replace("tests/task-run-panel-mounted.test.ts", "tests/unrelated.test.ts")),
    source.replace(guiJob, guiJob.replace("npx playwright test tests/sidebar-resize.spec.ts", "true")),
    source.replace(guiJob, guiJob.replace("for round in 1 2 3 4 5; do", "for round in 1; do")),
    source.replaceAll("scripts/prepare-cognitive-author-dependencies.ts", "scripts/omitted.ts"),
    source.replace("tests/connection-read-diagnostics-mounted.test.ts\n          done", "--test-name-pattern=fast\n          done"),
    source.replace("tests/connection-read-diagnostics-mounted.test.ts\n          done", "tests/connection-read-diagnostics-mounted.test.ts || true\n          done"),
    source.replace(" tests/connection-read-diagnostics-mounted.test.ts\n          done", "\n          done"),
    source.replace("      - application/tests/connection-read-diagnostics-mounted.test.ts\n", ""),
  ]) assert.throws(() => verifyNotesGuiStability(changed));
});

test("Harness stack stability must pass five times at the default budget after the complete installed inventory", () => {
  const source = readFileSync(new URL("../../.github/workflows/linux-sandbox-service.yml", import.meta.url), "utf8");
  verifyHarnessStackStability(source);
  for (const changed of [
    source.replace("for round in 1 2 3 4 5; do", "for round in 1; do"),
    source.replace("RUST_MIN_STACK=2097152", "RUST_MIN_STACK=8388608"),
    source.replace("--exact --test-threads=1\n          done", "--exact --test-threads=1 || true\n          done"),
  ]) assert.throws(() => verifyHarnessStackStability(changed));
});

test("the latest commit must pass every timing and healthy-idle case five times, not retry failures", () => {
  const source = readFileSync(new URL("../../.github/workflows/application-native-regressions.yml", import.meta.url), "utf8");
  verifyTimingStability(source);
  for (const changed of [
    source.replace("timeout-minutes: 35", "timeout-minutes: 20"),
    source.replace("--repeat-each=5", "--repeat-each=1"),
    source.replace("            tests/platform-history-cache.spec.ts \\\n", ""),
    source.replace("            tests/search-panel.spec.ts \\\n", ""),
    source.replace("            tests/exchange-controller.spec.ts \\\n", ""),
    source.replace("--repeat-each=5", "--retries=5"),
    source.replace("--repeat-each=5", "--repeat-each=5 --grep fast"),
  ]) assert.throws(() => verifyTimingStability(changed));
});

test("the paired reference fixture serves only its prepared loopback resources without relaxing navigation", () => {
  const fixture = readFileSync(
    new URL("../../application/tests/exchange-reference-preparation-mounted.test.ts", import.meta.url),
    "utf8",
  );
  function verify(source) {
    assert.match(source, /server\.listen\(0, "127\.0\.0\.1"\)/);
    assert.match(source, /request\.method === "GET" \? assets\.get\(request\.url \?\? ""\) : undefined/);
    assert.match(source, /serviceWorkers: "block"/);
    assert.match(source, /!fixtureURLs\.has\(url\.href\),\s*\(route\) => route\.abort\(\)/);
    assert.match(source, /const referenceBootBudgetMs = 10_000/);
    assert.match(source, /page\.setDefaultTimeout\(referenceBootBudgetMs\)/);
    assert.match(source, /deadline = performance\.now\(\) \+ referenceBootBudgetMs/);
    assert.match(source, /\(await page\.goto\(entry, \{ waitUntil: "commit", timeout: remaining\(\) \}\)\)\?\.ok\(\)/);
    assert.match(source, /stylesheet\?\.sheet\s*&&\s*!!Reflect\.get\(window, "referenceFixture"\)\s*&&/);
    assert.match(source, /\{ polling: 50, timeout: remaining\(\) \}/);
    assert.doesNotMatch(source, /route\.fulfill\(/);
  }
  verify(fixture);
  for (const changed of [
    fixture.replace('server.listen(0, "127.0.0.1")', 'server.listen(0, "0.0.0.0")'),
    fixture.replace("!fixtureURLs.has(url.href)", "false"),
    fixture.replace("referenceBootBudgetMs = 10_000", "referenceBootBudgetMs = 20_000"),
    fixture.replace('waitUntil: "commit", timeout: remaining()', 'waitUntil: "commit", timeout: 0'),
    fixture.replace("!!stylesheet?.sheet &&", "true &&"),
    fixture.replace("{ polling: 50, timeout: remaining() }", "{ polling: 50, timeout: 0 }"),
    fixture.replace("route.abort()", "route.fulfill({ body: 'synthetic response' })"),
  ]) assert.throws(() => verify(changed));
});

function verifyModelSettingsDiagnostic(source) {
  const triggers = source.slice(0, source.indexOf("\npermissions:"));
  for (const path of [
    "application/apps/web/src/ModelSettings.tsx",
    "application/tests/model-settings.spec.ts",
    "application/tests/ui-consistency.spec.ts",
    "application/tests/execution-ui-details.spec.ts",
    "application/tests/fixtures/painted-sweep.ts",
    "application/tests/painted-sweep.test.ts",
  ]) assert.ok(triggers.includes(`      - ${path}\n`), `${path} must trigger diagnostics`);
  const job = jobSource(source, "remaining-browser-regressions");
  const step = job.split("\n      - ").find(part =>
    part.includes("name: Reproduce every remaining full Web failure without retries"),
  );
  assert.ok(step);
  assert.match(step, /npm run test:e2e -- --forbid-only/);
  for (const path of ["tests/model-settings.spec.ts", "tests/ui-consistency.spec.ts", "tests/execution-ui-details.spec.ts"])
    assert.ok(step.includes(`            ${path} \\\n`), `${path} must run as a complete file`);
  assert.doesNotMatch(step, /--grep|--shard|--retries|--list|continue-on-error|\bif:|\|\|/);
}

test("model-setting icons and their global layout tests trigger complete early browser diagnostics", () => {
  const source = readFileSync(new URL("../../.github/workflows/application-native-regressions.yml", import.meta.url), "utf8");
  verifyModelSettingsDiagnostic(source);
});

test("settings diagnostic trigger omissions, narrowed files and hidden failures cannot pass coverage", () => {
  const source = readFileSync(new URL("../../.github/workflows/application-native-regressions.yml", import.meta.url), "utf8");
  for (const changed of [
    source.replace("      - application/tests/ui-consistency.spec.ts\n", ""),
    source.replace("            tests/ui-consistency.spec.ts \\\n", ""),
    source.replace("      - application/tests/fixtures/painted-sweep.ts\n", ""),
    source.replace("            tests/execution-ui-details.spec.ts \\\n", ""),
    source.replace(" --forbid-only", ""),
    source.replace(" --forbid-only", " --forbid-only --grep settings"),
    source.replace(" --forbid-only", " --forbid-only --retries=1"),
    source.replace("name: Reproduce every remaining full Web failure without retries", "continue-on-error: true\n        name: Reproduce every remaining full Web failure without retries"),
  ]) assert.throws(() => verifyModelSettingsDiagnostic(changed));
});

function verifyNativeRuntimeArtifact(source) {
  const job = jobSource(source, "native-sandbox-macos");
  const steps = job.split("\n      - ");
  const stamp = steps.findIndex((step) =>
    step.includes("name: Pin native test binary source identity"),
  );
  const firstNativeTest = steps.findIndex((step) =>
    step.includes("name: Verify native sandbox boundary"),
  );
  const lastContract = steps.findIndex((step) =>
    step.includes("name: Verify signed Edge installer contract"),
  );
  const stage = steps.findIndex((step) =>
    step.includes(
      "name: Stage the exact native-tested macOS development Runtime",
    ),
  );
  const upload = steps.findIndex((step) =>
    step.includes("name: Preserve the native-tested macOS development Runtime"),
  );
  assert.ok(lastContract >= 0 && stage > lastContract && upload > stage);
  assert.ok(stamp >= 0 && stamp < firstNativeTest);
  assert.ok(
    steps[stamp].includes(
      'printf \'MORPHZ_BUILD_GIT_COMMIT=%s\\n\' "$(git rev-parse --short=12 HEAD)" >> "$GITHUB_ENV"',
    ),
  );
  assert.doesNotMatch(steps[stamp], /\bif:|continue-on-error|\|\|\s*true/);
  assert.match(steps[stage], /test -x target\/debug\/morphz/);
  assert.ok(
    steps[stage].includes('expected_commit="$(git rev-parse --short=12 HEAD)"'),
  );
  assert.ok(
    steps[stage].includes('version="$(target/debug/morphz --version)"'),
  );
  assert.ok(steps[stage].includes('*"$expected_commit"*) ;;'));
  assert.ok(
    steps[stage].includes(
      'install -m 0755 target/debug/morphz "$destination/morphz"',
    ),
  );
  assert.ok(
    steps[stage].includes(
      'git rev-parse HEAD > "$destination/source-commit.txt"',
    ),
  );
  assert.ok(
    steps[stage].includes('sh scripts/stage-release-legal.sh "$destination"'),
  );
  assert.match(steps[stage], /shasum -a 256 morphz > morphz\.sha256/);
  assert.match(
    steps[upload],
    /name: morphz-macos-development-runtime-\$\{\{ runner.arch \}\}/,
  );
  assert.match(steps[upload], /if-no-files-found: error/);
  assert.match(steps[upload], /retention-days: 7/);
  for (const step of [steps[stage], steps[upload]])
    assert.doesNotMatch(
      step,
      /\bif:|continue-on-error|\|\|\s*true|gh release|softprops\/action-gh-release/,
    );
}

test("macOS acceptance uses a commit-fenced, checksummed artifact only after native contracts pass", () => {
  const runtimeWorkflow = readFileSync(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  verifyNativeRuntimeArtifact(runtimeWorkflow);
  for (const [before, after] of [
    ["MORPHZ_BUILD_GIT_COMMIT=%s", "MORPHZ_UNUSED_GIT_COMMIT=%s"],
    ['*"$expected_commit"*) ;;', "*) ;;"],
    ["shasum -a 256 morphz > morphz.sha256", "true"],
    [
      "name: Preserve the native-tested macOS development Runtime",
      "name: Preserve the native-tested macOS development Runtime\n        if: always()",
    ],
    [
      "if-no-files-found: error\n          retention-days: 7",
      "if-no-files-found: ignore\n          retention-days: 7",
    ],
  ])
    assert.throws(() =>
      verifyNativeRuntimeArtifact(runtimeWorkflow.replace(before, after)),
    );
});

test("optional render profiling cannot replace or disable the normal Runtime CI inventory", () => {
  const source = readFileSync(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /conversation_profile:\s+description:[^\n]+\s+required: false\s+default: false\s+type: boolean/,
  );
  const profile = jobSource(source, "conversation-profile");
  assert.ok(
    profile.includes(
      "if: ${{ github.event_name == 'workflow_dispatch' && inputs.conversation_profile }}",
    ),
  );
  assert.match(
    profile,
    /uses: \.\/.github\/workflows\/conversation-performance-diagnostics.yml/,
  );
  for (const name of [
    "application-source-resources",
    "session-io",
    "check",
    "test",
    "postgres-conformance",
    "native-sandbox-macos",
    "native-sandbox-linux",
    "native-sandbox-windows",
    "build",
    "dashboard",
    "website",
  ])
    assert.doesNotMatch(
      jobSource(source, name),
      /inputs\.conversation_profile|needs:.*conversation-profile/,
    );
});

function runtimeStep(source) {
  const job = jobSource(source, "runtime-contract");
  const step = job
    .split("\n      - ")
    .find((part) => /npm --prefix application test --/.test(part));
  assert.ok(step, "Runtime contract uses the managed npm test entry");
  assert.match(step, /MORPHZ_TEST_REQUIRED_CAPABILITIES: postgres,runtime/);
  assert.doesNotMatch(step, /continue-on-error|\|\|\s*true/);
  return {
    files: [...step.matchAll(/tests\/([a-z0-9-]+\.test\.ts)/g)].map(
      (match) => match[1],
    ),
    flags: new Set(
      [...step.matchAll(/(MORPHZ_[A-Z0-9_]+): "1"/g)].map((match) => match[1]),
    ),
  };
}

function verify(source) {
  const regular = runtimeStep(source);
  const cognitive = jobSource(source, "cognitive-runtime-contract");
  assert.match(
    cognitive,
    /npm exec --offline -- node scripts\/ci-cognitive-runtime\.mjs/,
  );
  const environment = cognitiveRuntimeEnvironment({});
  const cognitiveFiles = cognitiveRuntimeFiles.map((file) =>
    file.replace(/^tests\//, ""),
  );
  for (const entry of cases) {
    const regularRuns =
      regular.files.includes(entry.file) && regular.flags.has(entry.flag);
    const cognitiveRuns =
      cognitiveFiles.includes(entry.file) && environment[entry.flag] === "1";
    assert.ok(
      regularRuns || cognitiveRuns,
      `${entry.file}: ${entry.name} has no mandatory CI owner with ${entry.flag}=1`,
    );
  }
  assert.equal(new Set(regular.files).size, regular.files.length);
}

test("every declared actual Runtime application case has a mandatory CI owner", () => {
  assert.ok(
    cases.length >= 20,
    "the existing capability inventory must not shrink",
  );
  verify(workflow);
});

for (const file of [
  "composer-request-isolation.test.ts",
  "browser-edge-actual-runtime.test.ts",
  "browser-edge-network-actual-runtime.test.ts",
  "host-tool-current-runtime.test.ts",
  "infer-model-controls-runtime.test.ts",
  "agent-reader-import-runtime.test.ts",
  "wechat-interrupt.test.ts",
]) {
  test(`${file}: removing the previously omitted file fails coverage`, () => {
    assert.throws(
      () => verify(workflow.replace(`tests/${file}`, "")),
      /no mandatory CI owner/,
    );
  });
}

test("an unset import flag or optional Runtime gate cannot disguise omitted integrations", () => {
  assert.throws(
    () =>
      verify(
        workflow.replace(
          'MORPHZ_READER_IMPORT_RUNTIME_E2E: "1"',
          'MORPHZ_READER_IMPORT_RUNTIME_E2E: "0"',
        ),
      ),
    /no mandatory CI owner/,
  );
  const job = jobSource(workflow, "runtime-contract");
  assert.throws(() =>
    verify(workflow.replace(job, job.replace("postgres,runtime", "postgres"))),
  );
});

function verifyBrowserRuntime(source) {
  const runtime = jobSource(source, "runtime-build");
  const buildSteps = runtime.split("\n      - ");
  const build = buildSteps.findIndex((step) =>
    /\.\/scripts\/cargo-dev\.sh build --locked -p morphz --bin morphz/.test(step),
  );
  const upload = buildSteps.findIndex((step) =>
    /uses: \.\/\.github\/actions\/upload-ci-artifact/.test(step),
  );
  assert.ok(build >= 0 && upload > build, "build the actual Runtime before publishing it");
  assert.doesNotMatch(buildSteps[build], /continue-on-error|\|\|\s*true|\bif:/);
  assert.match(buildSteps[build], /test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"/);
  assert.match(runtime, /uses: dtolnay\/rust-toolchain@/);

  const web = jobSource(source, "web-browser");
  assert.match(web, /^    needs: \[impact, runtime-build\]$/m);
  const steps = web.split("\n      - ");
  const browser = steps.findIndex((step) => /npm run test:e2e/.test(step));
  const install = steps.findIndex((step) => /uses: \.\/\.github\/actions\/use-application-runtime/.test(step));
  assert.ok(
    install >= 0 && install < browser,
    "every shard needs the source-built Runtime before running the complete browser inventory",
  );
  assert.match(steps[install], /artifact-id: \$\{\{ needs\.runtime-build\.outputs\.artifact-id \}\}/);
  assert.match(steps[install], /sha256: \$\{\{ needs\.runtime-build\.outputs\.sha256 \}\}/);
  assert.doesNotMatch(steps[install], /continue-on-error|\bif:/);
}

test("the complete browser inventory uses the actual Runtime built from this checkout", () => {
  verifyBrowserRuntime(workflow);
});

function verifyManagedRuntimeAcceptance(application, runtime) {
  const command = "run: node --test application/scripts/managed-runtime-acceptance.test.mjs";
  for (const [source, jobName, prerequisite] of [
    [application, "runtime-contract", "uses: ./.github/actions/use-application-runtime"],
    [runtime, "native-sandbox-macos", "name: Verify native sandbox boundary"],
  ]) {
    const steps = jobSource(source, jobName).split("\n      - ");
    const buildOrHandoff = steps.findIndex((step) => step.includes(prerequisite));
    const nativeTest = steps.findIndex((step) => step.trimEnd().endsWith(command));
    assert.ok(buildOrHandoff >= 0 && nativeTest > buildOrHandoff, `${jobName} must run the real cold-start test after acquiring the native binary`);
    assert.doesNotMatch(steps[nativeTest], /\bif:|continue-on-error|\|\||--test-name-pattern/);
    if (jobName === "native-sandbox-macos") {
      const preparation = steps.findIndex((step) => /uses: actions\/setup-node@/.test(step));
      assert.ok(preparation >= 0 && preparation < buildOrHandoff);
      const deadline = Number(steps[preparation].match(/timeout-minutes: (\d+)/)?.[1]);
      assert.ok(deadline > 0 && deadline <= 8);
      assert.doesNotMatch(steps[preparation], /\bif:|continue-on-error/);
    }
  }
}

test("both CI workflows run the complete managed Runtime acceptance against their actual binaries", () => {
  const runtime = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  verifyManagedRuntimeAcceptance(workflow, runtime);
  const command = "node --test application/scripts/managed-runtime-acceptance.test.mjs";
  assert.throws(() => verifyManagedRuntimeAcceptance(workflow.replace(command, "true"), runtime));
  assert.throws(() => verifyManagedRuntimeAcceptance(workflow, runtime.replace(command, command + " || true")));
  const nativeJob = jobSource(runtime, "native-sandbox-macos");
  const noNodeDeadline = nativeJob.replace("timeout-minutes: 8\n", "");
  assert.throws(() => verifyManagedRuntimeAcceptance(workflow, runtime.replace(nativeJob, noNodeDeadline)));
});

test("omitting or ignoring the Runtime build or a shard's verified handoff fails the gate", () => {
  const web = jobSource(workflow, "web-browser");
  const command = "./scripts/cargo-dev.sh build --locked -p morphz --bin morphz";
  const handoff = "uses: ./.github/actions/use-application-runtime";
  for (const changed of [
    workflow.replace(command, "true"),
    workflow.replace(command, `${command} || true`),
    workflow.replace(web, web.replace("needs: [impact, runtime-build]", "needs: impact")),
    workflow.replace(web, web.replace(handoff, "run: echo omitted")),
    workflow.replace(web, web.replace(handoff, `continue-on-error: true\n        ${handoff}`)),
  ]) {
    assert.throws(() => verifyBrowserRuntime(changed));
  }
});

function verifyNativeFocus(source) {
  const desktop = jobSource(source, "desktop");
  const step = desktop
    .split("\n      - ")
    .find((part) =>
      part.includes("npm test -- tests/exchange-read-receipts-mounted.test.ts"),
    );
  assert.ok(step, "native foreground/background case has a dedicated CI owner");
  assert.match(
    step,
    /MORPHZ_TEST_REQUIRED_CAPABILITIES: postgres,native-focus/,
  );
  assert.match(step, /MORPHZ_TEST_NATIVE_FOCUS: "1"/);
  assert.doesNotMatch(step, /continue-on-error|\|\|\s*true/);
}

test("native foreground/background coverage is required rather than indefinitely optional", () => {
  verifyNativeFocus(workflow);
  for (const changed of [
    workflow.replace(
      "npm test -- tests/exchange-read-receipts-mounted.test.ts",
      "npm test -- tests/test-electron-readiness.test.ts",
    ),
    workflow.replace(
      'MORPHZ_TEST_NATIVE_FOCUS: "1"',
      'MORPHZ_TEST_NATIVE_FOCUS: "0"',
    ),
    workflow.replace("postgres,native-focus", "postgres"),
  ])
    assert.throws(() => verifyNativeFocus(changed));
});

function verifyCompleteWebPartitions(source) {
  const node = jobSource(source, "web-node");
  const complete = jobSource(source, "web-node-complete");
  const browser = jobSource(source, "web-browser");
  const required = jobSource(source, "web");
  assert.ok(node.split("\n").includes(
    '            ' + linuxNodeTest + ' -- --test-concurrency=1 --test-shard=${{ matrix.shard }}/2',
  ));
  assert.match(node, /fail-fast: false\s+matrix:\s+shard: \[1, 2\]/);
  assert.match(node, /timeout-minutes: 90/);
  assert.match(node, /id: coverage/);
  assert.match(node, /MORPHZ_TEST_COVERAGE_LOG="\$RUNNER_TEMP\/linux-node-shard-\$\{\{ matrix.shard \}\}\.log"/);
  assert.match(node, /verify-application-node-shards\.py capture/);
  assert.ok(node.includes('--shard "${{ matrix.shard }}/2" --commit "$GITHUB_SHA"'));
  assert.ok(node.includes('--github-output "$GITHUB_OUTPUT"'));
  assert.doesNotMatch(node, /(?:include|exclude):|continue-on-error|--test-name-pattern|--test-skip-pattern|\|\s*tee/);
  assert.doesNotMatch(node, /npm run test:e2e/);
  assert.match(complete, /name: Shared application full Node inventory\n/);
  assert.match(complete, /needs: \[impact, web-node\]/);
  assert.match(complete, /if: \$\{\{ always\(\) && needs\.impact\.outputs\.application == 'true' \}\}/);
  assert.ok(complete.includes('NODE_RESULT: ${{ needs.web-node.result }}'));
  assert.ok(complete.includes('test "$NODE_RESULT" = success'));
  assert.ok(complete.includes('verify-application-node-shards.py verify --report-prefix WEB_NODE --total 2 --commit "$GITHUB_SHA"'));
  assert.doesNotMatch(complete, /continue-on-error|actions\/download-artifact|--directory/);
  for (const index of [1, 2]) {
    assert.ok(node.includes(`report_${index}: \${{ steps.coverage.outputs.report_${index} }}`));
    assert.ok(complete.includes(`WEB_NODE_REPORT_${index}: \${{ needs.web-node.outputs.report_${index} }}`));
  }
  assert.doesNotMatch(browser, /\bnpm test\b/);
  assert.match(browser, /fail-fast: false\s+matrix:\s+shard: \[1, 2, 3, 4\]/);
  assert.doesNotMatch(
    browser,
    /(?:include|exclude):|continue-on-error|--grep|--last-failed/,
  );
  assert.match(
    browser,
    /npm run test:e2e -- --shard=\$\{\{ matrix.shard \}\}\/4 --forbid-only\s*$/m,
  );
  assert.match(
    browser,
    /name: application-web-failures-\$\{\{ matrix.shard \}\}/,
  );
  assert.match(required, /name: Shared application and Web\n/);
  assert.match(required, /needs: \[impact, web-node-complete, web-browser\]/);
  assert.match(required, /if: \$\{\{ always\(\) && needs\.impact\.outputs\.application == 'true' \}\}/);
  for (const [variable, dependency] of [
    ["NODE", "web-node-complete"],
    ["BROWSER", "web-browser"],
  ]) {
    assert.ok(
      required.includes(
        `${variable}_RESULT: \${{ needs.${dependency}.result }}`,
      ),
    );
    assert.ok(required.includes(`test "$${variable}_RESULT" = success`));
  }
  assert.doesNotMatch(required, /continue-on-error|\|\|\s*true/);
}

test("full Node and complementary browser shards cannot be cancelled behind a green required check", () => {
  verifyCompleteWebPartitions(workflow);
  const nodeCommand = linuxNodeTest + " -- --test-concurrency=1 --test-shard=${{ matrix.shard }}/2";
  for (const [before, after] of [
    [nodeCommand, linuxNodeTest],
    [nodeCommand, nodeCommand.replace("--test-concurrency=1", "--test-concurrency=4")],
    [nodeCommand, nodeCommand + " tests/only-one.test.ts"],
    [nodeCommand, nodeCommand + " --test-name-pattern=focused"],
    [nodeCommand, nodeCommand + " | tee ignored.log"],
    ["shard: [1, 2]", "shard: [1]"],
    ["fail-fast: false", "fail-fast: true"],
    ["MORPHZ_TEST_COVERAGE_LOG=", "OMITTED_LOG="],
    ["verify-application-node-shards.py capture", "echo omitted"],
    ['--github-output "$GITHUB_OUTPUT"', "--omitted-output"],
    ["steps.coverage.outputs.report_2", "steps.coverage.outputs.report_1"],
    ["needs: [impact, web-node-complete, web-browser]", "needs: [impact, web-node-complete]"],
    ['test "$BROWSER_RESULT" = success', "true"],
    ["/4 --forbid-only", "/3 --forbid-only"],
    ["/4 --forbid-only", "/4 --forbid-only --grep focused"],
  ])
    assert.throws(() =>
      verifyCompleteWebPartitions(workflow.replace(before, after)),
    );
  const complete = jobSource(workflow, "web-node-complete");
  for (const changed of [
    complete.replace("needs: [impact, web-node]", "needs: [impact, web-browser]"),
    complete.replace("always() && needs.impact.outputs.application == 'true'", "needs.impact.outputs.application == 'true'"),
    complete.replace('test "$NODE_RESULT" = success', "true"),
    complete.replace("verify-application-node-shards.py verify", "echo omitted"),
    complete.replace("--report-prefix WEB_NODE", "--report-prefix MACOS_NODE"),
    complete.replace("--total 2", "--total 4"),
    complete.replace("needs.web-node.outputs.report_2", "needs.web-node.outputs.report_1"),
  ]) assert.throws(() => verifyCompleteWebPartitions(workflow.replace(complete, changed)));
  const browser = jobSource(workflow, "web-browser");
  for (const changed of [
    browser.replace("shard: [1, 2, 3, 4]", "shard: [1, 2, 3]"),
    browser.replace("fail-fast: false", "fail-fast: true"),
  ]) assert.throws(() => verifyCompleteWebPartitions(workflow.replace(browser, changed)));
});

function macBrowserFiles(
  directory = new URL("../../application/tests/", import.meta.url),
  prefix = "tests/",
) {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const path = new URL(entry.name, directory);
      if (entry.isDirectory())
        return macBrowserFiles(
          new URL(`${entry.name}/`, directory),
          `${prefix}${entry.name}/`,
        );
      if (!entry.isFile() || !entry.name.endsWith(".spec.ts")) return [];
      return /test\.skip\(\s*process\.platform\s*!==\s*["']darwin["']/.test(
        readFileSync(path, "utf8"),
      )
        ? [`${prefix}${entry.name}`]
        : [];
    })
    .sort();
}

function verifyNativeBrowser(source, files = macBrowserFiles()) {
  const desktop = jobSource(source, "desktop");
  assert.match(desktop, /runs-on: macos-/);
  const impact = "    if: ${{ needs.impact.outputs.application == 'true' }}\n";
  assert.ok(desktop.includes(impact), "native acceptance uses the validated application impact receipt");
  assert.doesNotMatch(desktop.replace(impact, ""), /^    (?:if:|continue-on-error:)/m);
  const commands = desktop.split("\n      - ").flatMap((step) => {
    const lines = step.replace(/\\\r?\n\s*/g, " ");
    return [
      ...lines.matchAll(/^\s*(?:run:\s*)?npx playwright test\s+([^\n]+)/gm),
    ].map((match) => ({
      step,
      tokens: match[1].split(/\s+#/)[0].trim().split(/\s+/),
    }));
  });
  const owners = files.map((file) => {
    const found = commands.filter(({ tokens }) => tokens.includes(file));
    assert.equal(
      found.length,
      1,
      `${file} has no single mandatory macOS native browser owner`,
    );
    return found[0];
  });
  for (const { step, tokens } of owners) {
    assert(
      tokens.includes("--forbid-only"),
      "native browser coverage rejects test.only",
    );
    assert.doesNotMatch(
      step,
      /\bif:|continue-on-error|\|\||--grep|--last-failed|--list|--retries|\s-g\s/,
    );
  }
}

function verifyCaptureStability(source) {
  const desktop = jobSource(source, "desktop");
  const step = desktop.split("\n      - ").find((part) =>
    part.includes("name: Require five native capture completion passes without retries"),
  );
  assert.ok(step, "native picker completion must have a repeated CI owner");
  assert.match(step, /(?:^|\n)        timeout-minutes: 10\n/);
  assert.match(step, /MORPHZ_TEST_SOFTWARE_RENDERING: "1"/);
  assert.match(step, /run: npx playwright test tests\/capture-window\.spec\.ts --repeat-each=5 --forbid-only\n/);
  assert.doesNotMatch(step, /\bif:|continue-on-error|\|\||--grep|--shard|--retries|--last-failed|--list/);
  verifyNativeBrowser(source);
}

test("native capture completion passes five times without dropping its foreground or outcome checks", () => {
  verifyCaptureStability(workflow);
  const name = "      - name: Require five native capture completion passes without retries\n";
  const command = "        run: npx playwright test tests/capture-window.spec.ts --repeat-each=5 --forbid-only\n";
  const step = jobSource(workflow, "desktop").split("\n      - ").find((part) => part.includes("name: Require five native capture completion passes without retries"));
  assert.ok(step);
  for (const changed of [
    workflow.replace(step, ""),
    workflow.replace(step, step.replace("        timeout-minutes: 10\n", "")),
    workflow.replace('          MORPHZ_TEST_SOFTWARE_RENDERING: "1"\n', ""),
    workflow.replace('MORPHZ_TEST_SOFTWARE_RENDERING: "1"', 'MORPHZ_TEST_SOFTWARE_RENDERING: "0"'),
    workflow.replace(command, command.replace("--repeat-each=5", "--repeat-each=1")),
    workflow.replace(command, command.replace("--repeat-each=5", "--retries=5")),
    workflow.replace(command, command.replace("--forbid-only", "--forbid-only --grep fast")),
    workflow.replace(command, command.replace("--forbid-only", "--forbid-only || true")),
    workflow.replace(name, name + "        continue-on-error: true\n"),
  ]) assert.throws(() => verifyCaptureStability(changed));
});

test("every declared macOS-only browser file has a mandatory unfiltered CI owner", () => {
  const files = macBrowserFiles();
  for (const expected of [
    "tests/capture-window.spec.ts",
    "tests/sidebar-native.spec.ts",
    "tests/sidebar-resize.spec.ts",
  ])
    assert(
      files.includes(expected),
      `the existing native contract must not disappear: ${expected}`,
    );
  verifyNativeBrowser(workflow, files);
});

test("native browser omission, optional execution and name filters cannot pass coverage", () => {
  const desktop = jobSource(workflow, "desktop");
  for (const changed of [
    desktop.replace("needs.impact.outputs.application == 'true'", "false"),
    desktop.replace("needs.impact.outputs.application == 'true'", "github.event_name == 'push'"),
    desktop.replace("needs.impact.outputs.application == 'true'", "needs.impact.outputs.runtime == 'true'"),
    desktop.replace(" tests/sidebar-resize.spec.ts", ""),
    desktop.replace(/runs-on: macos-[^\n]+/, "runs-on: ubuntu-latest"),
    desktop.replace(
      "run: npx playwright test",
      "continue-on-error: true\n        run: npx playwright test",
    ),
    desktop.replace(
      "run: npx playwright test",
      "if: always()\n        run: npx playwright test",
    ),
    desktop.replace("--forbid-only", "--forbid-only --grep focused"),
    desktop.replace("--forbid-only", ""),
  ])
    assert.throws(() =>
      verifyNativeBrowser(workflow.replace(desktop, changed)),
    );
  assert.throws(() =>
    verifyNativeBrowser(workflow, [
      ...macBrowserFiles(),
      "tests/new-native-contract.spec.ts",
    ]),
  );
});

function verifyStorageInventory(source) {
  const storage = jobSource(source, "storage-postgres");
  assert.match(storage, /timeout-minutes: 120/);
  const step = storage
    .split("\n      - ")
    .find((part) =>
      part.includes(
        "name: Require PostgreSQL and cloud conformance; audit every remaining skip",
      ),
    );
  assert(step);
  assert.match(step, /MORPHZ_TEST_REQUIRED_CAPABILITIES: postgres,s3/);
  assert.ok(step.split("\n").includes("          " + linuxNodeTest + " -- --test-concurrency=1"));
  assert.doesNotMatch(
    step,
    /continue-on-error|--test-name-pattern|--test-skip-pattern|--test-only/,
  );
  assert.doesNotMatch(step, /^.*run-ci-xvfb.*\|\|/m);
}

test("the complete PostgreSQL/cloud inventory bounds file scheduling without omitting tests or required capabilities", () => {
  verifyStorageInventory(workflow);
});

test("parallel storage files, a narrowed inventory or a dropped required backend fail the CI gate", () => {
  const storage = jobSource(workflow, "storage-postgres");
  for (const changed of [
    storage.replace("--test-concurrency=1", "--test-concurrency=4"),
    storage.replace(
      "--test-concurrency=1",
      "--test-concurrency=1 tests/cloud-artifact-store.test.ts",
    ),
    storage.replace("postgres,s3", "postgres"),
    storage.replace("timeout-minutes: 120", "timeout-minutes: 60"),
  ])
    assert.throws(() =>
      verifyStorageInventory(workflow.replace(storage, changed)),
    );
});

test("optimized Runtime CI requires three complete concurrent Provider recovery passes without retries", () => {
  const source = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  function verify(candidate) {
    const job = jobSource(candidate, "build");
    assert.match(job, /cargo build --release --workspace/);
    assert.match(job, /for round in 1 2 3; do/);
    assert.match(job, /python3 scripts\/verify-provider-wait\.py --binary target\/release\/morphz --output "\$RUNNER_TEMP\/provider-wait-\$round"/);
    assert.doesNotMatch(job, /continue-on-error|\|\|\s*true|--test-name-pattern|--retries/);
    assert.ok(job.indexOf("cargo build --release") < job.indexOf("python3 scripts/verify-provider-wait.py"));
  }
  verify(source);
  const job = jobSource(source, "build");
  for (const changed of [job.replace("for round in 1 2 3; do", "for round in 1; do"),
    job.replace("python3 scripts/verify-provider-wait.py", "echo omitted"),
    job.replace('--output "$RUNNER_TEMP/provider-wait-$round"', '--output "$RUNNER_TEMP/provider-wait-$round" || true')])
    assert.throws(() => verify(source.replace(job, changed)));
});
