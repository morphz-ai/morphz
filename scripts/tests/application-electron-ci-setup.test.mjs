import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { prepareTestElectron } from "../setup-test-electron.mjs";

const workflow = readFileSync(
  new URL("../../.github/workflows/application.yml", import.meta.url),
  "utf8",
);
const jobs = [
  "web-node",
  "web-browser",
  "storage-postgres",
  "macos-node",
  "desktop",
  "cognitive-runtime-contract",
  "runtime-contract",
];
const macPostgres = "uses: ./.github/actions/setup-macos-test-postgres";
const macChromium = "uses: ./.github/actions/setup-macos-test-chromium";
const electronSetup = "uses: ./.github/actions/setup-test-electron";
const nodeXvfb = "bash ../scripts/run-ci-xvfb.sh 1280x1024x24";
const webXvfb = "bash ../scripts/run-ci-xvfb.sh 1920x1200x24";

function verifyIntelTestDependencies(job) {
  assert.match(job, /^    runs-on: macos-26-intel$/m);
  const consumer = job.indexOf("npm test");
  assert.ok(consumer > 0);
  for (const [action, budget] of [[macPostgres, 8], [macChromium, 12]]) {
    const setup = job.split("\n      - ").filter(part => part.includes(action));
    assert.equal(setup.length, 1, action);
    assert.ok(job.indexOf(action) < consumer, action);
    assert.match(setup[0], new RegExp(`^        timeout-minutes: ${budget}$`, "m"));
    assert.doesNotMatch(setup[0], /\bif:|continue-on-error/);
  }
  assert.doesNotMatch(job, /brew install postgresql|brew --prefix postgresql/);
  assert.ok(job.includes('test -x "${MORPHZ_TEST_POSTGRES_BIN_DIR:?}/postgres"'));
}

function jobSource(source, name) {
  const header = `\n  ${name}:\n`;
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `missing ${name} job`);
  const tail = source.slice(start + header.length);
  const next = tail.search(/^  [a-z][a-z0-9-]*:\s*$/m);
  return next === -1 ? tail : tail.slice(0, next);
}

function verifyElectronDependency(job, consumer) {
  const dependencies = job.indexOf("npm ci");
  const prepare = job.indexOf(electronSetup);
  assert.ok(dependencies >= 0 && prepare > dependencies && consumer > prepare);
  const steps = job.split("\n      - ").filter((step) => step.includes(electronSetup));
  assert.equal(steps.length, 1, "one installer owner");
  assert.match(steps[0], /^        timeout-minutes: 8$/m);
  assert.doesNotMatch(steps[0], /\bif:|continue-on-error|\|\|\s*true/);
}

function verify(source) {
  for (const name of jobs) {
    const job = jobSource(source, name);
    const tests = name === "web-browser" ? job.indexOf("npm run test:e2e") :
      job.search(/\bnpm(?: --prefix application)? test\b/);
    verifyElectronDependency(job, tests);
  }
  for (const name of ["web-node", "storage-postgres"]) {
    const job = jobSource(source, name);
    assert.match(job, /apt-get install[^\n]*\bxvfb\b[^\n]*\bxauth\b/);
    assert.ok(job.includes(nodeXvfb + " npm test"));
    assert.ok(
      job.indexOf("xvfb xauth") < job.indexOf(nodeXvfb + " npm test"),
      `${name}: a virtual display must exist before the full native inventory`,
    );
  }
  const web = jobSource(source, "web-browser");
  assert.match(
    web,
    /^      - run: bash \.\.\/scripts\/run-ci-xvfb\.sh 1920x1200x24 npm run test:e2e -- --shard=\$\{\{ matrix.shard \}\}\/4 --forbid-only\s*$/m,
    "the complete browser inventory needs an authenticated native display too",
  );
}

test("every managed application CI job prepares pinned Electron before parallel imports", () =>
  verify(workflow));

test("native display wrapper preserves authorization, argument boundaries and child status", () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-fake-xvfb-"));
  try {
    writeFileSync(join(root, "xvfb-run"), [
      "#!/usr/bin/env bash",
      "set -eu",
      'test "$1" = -a',
      '[[ "$2" = --error-file=* ]]',
      'log="${2#--error-file=}"',
      '[[ -f "$log" && "$log" != /dev/* ]]',
      '[[ "$3" = "--server-args=-screen 0 $EXPECTED_SCREEN -noreset" ]]',
      "shift 3",
      'echo synthetic X server diagnostic > "$log"',
      'exec "$@"',
      "",
    ].join("\n"), { mode: 0o700 });
    const wrapper = fileURLToPath(new URL("../run-ci-xvfb.sh", import.meta.url));
    for (const [screen, code] of [["1280x1024x24", 19], ["1920x1200x24", 0]]) {
      const result = spawnSync("bash", [
        wrapper, screen, "bash", "-c", 'test "$2" = "arguments with spaces" || exit 3; exit "$1"',
        "test-command", String(code), "arguments with spaces",
      ], {
        encoding: "utf8",
        env: {
          ...process.env,
          TMPDIR: root,
          EXPECTED_SCREEN: screen,
          PATH: [root, process.env.PATH].join(delimiter),
        },
      });
      assert.ifError(result.error);
      assert.equal(result.status, code, result.stderr);
      if (code) assert.match(result.stderr, /Xvfb diagnostics:\s+synthetic X server diagnostic/);
      else assert.equal(result.stderr, "");
      assert.deepEqual(readdirSync(root), ["xvfb-run"]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Electron preparation caches only the locked archive, scoped to OS and architecture", () => {
  const action = readFileSync(new URL("../../.github/actions/setup-test-electron/action.yml", import.meta.url), "utf8");
  assert.match(action, /key: morphz-ci-electron-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-\$\{\{ hashFiles\('application\/package-lock\.json'\) \}\}/);
  assert.match(action, /path: \$\{\{ runner\.temp \}\}\/morphz-ci-electron/);
  assert.match(action, /electron_config_cache: \$\{\{ runner\.temp \}\}\/morphz-ci-electron/);
  assert.match(action, /run: node "\$GITHUB_WORKSPACE\/scripts\/setup-test-electron\.mjs"/);
  assert.doesNotMatch(action, /restore-keys|continue-on-error|\bif:/);
});

const fetchFailure = {
  status: 1,
  stderr: "TypeError: fetch failed\n    at async FetchDownloader.download (FetchDownloader.js:46:30)",
};
test("Electron installs after up to two transport failures and verifies the result once", async () => {
  for (const failure of [
    fetchFailure,
    { status: 1, stderr: "HTTPError: Response code 503\n    at FetchDownloader.download" },
  ]) {
    let attempted = 0;
    let verified = 0;
    const delays = [];
    const executable = await prepareTestElectron({
      install: () => ++attempted < 3 ? failure : { status: 0 },
      verify: () => { verified++; return "verified-electron"; },
      wait: async (ms) => { delays.push(ms); },
      report: () => {},
    });
    assert.equal(executable, "verified-electron");
    assert.equal(attempted, 3);
    assert.equal(verified, 1);
    assert.deepEqual(delays, [2000, 4000]);
  }
});

test("Electron transport exhaustion, timeout, checksum or broken installation cannot pass", async () => {
  const timeout = new Error("native installer timeout");
  for (const [failure, attempts, message] of [
    [fetchFailure, 3, /fetch failed/],
    [{ status: 1, stderr: "HTTPError: Response code 404\n    at FetchDownloader.download" }, 1, /404/],
    [{ status: 1, stderr: "Checksum mismatch" }, 1, /Checksum mismatch/],
    [{ error: timeout }, 1, /installer timeout/],
  ]) {
    let attempted = 0;
    await assert.rejects(prepareTestElectron({
      install: () => { attempted++; return failure; },
      verify: () => assert.fail("cannot verify a failed install"),
      wait: async () => {},
      report: () => {},
    }), message);
    assert.equal(attempted, attempts);
  }
  await assert.rejects(prepareTestElectron({
    install: () => ({ status: 0 }),
    verify: () => { throw new Error("executable invalid"); },
  }), /executable invalid/);
});

for (const name of jobs) {
  test(`${name}: missing, late or ignored Electron preparation is rejected`, () => {
    const job = jobSource(workflow, name);
    for (const changed of [
      job.replace(electronSetup, "run: echo missing"),
      job.replace(electronSetup, "run: echo too-late") + `\n      - ${electronSetup}\n        timeout-minutes: 8\n`,
      job.replace(electronSetup, `${electronSetup}\n        continue-on-error: true`),
    ])
      assert.throws(() => verify(workflow.replace(job, changed)));
  });
}

for (const name of ["web-node", "storage-postgres"]) {
  test(`${name}: full Node inventory cannot silently lose its native display`, () => {
    const job = jobSource(workflow, name);
    for (const changed of [
      job.replace("xvfb xauth", ""),
      job.replace(nodeXvfb + " npm test", "npm test"),
      job.replace(" 1280x1024x24", " 800x600x24"),
    ])
      assert.throws(() => verify(workflow.replace(job, changed)));
  });
}

test("Web browser inventory keeps its display without filtering native or performance cases", () => {
  const job = jobSource(workflow, "web-browser");
  const command = webXvfb + " npm run test:e2e";
  for (const replacement of [
    "npm run test:e2e",
    command + " -- tests/only-one.spec.ts",
    command.replace("1920x1200x24", "800x600x24"),
    command + " -ac",
  ])
    assert.throws(() => verify(workflow.replace(job, job.replace(command, replacement))));
});

test("Runtime's reusable source diagnostics never select an Electron lane from the caller event", () => {
  const source = readFileSync(new URL("../../.github/workflows/application-source-resources.yml", import.meta.url), "utf8");
  const native = readFileSync(new URL("../../.github/workflows/application-native-regressions.yml", import.meta.url), "utf8");
  function verifyIsolation(candidate) {
    assert.match(candidate, /  workflow_call:/);
    assert.doesNotMatch(candidate, /native_probes|github\.event_name|github\.ref|electron\/install|xvfb|linux-native-regressions/);
    assert.doesNotMatch(jobSource(candidate, "source-contracts"), /^    if:/m);
  }
  verifyIsolation(source);
  assert.throws(() => verifyIsolation(source.replace("  source-contracts:", "  source-contracts:\n    if: github.event_name == 'push'")));
  assert.throws(() => verifyIsolation(source + "\n  linux-native-regressions:\n    steps: []\n"));
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  function verifyExplicitNativeOwner(owner, candidate) {
    const entry = jobSource(owner, "native-regressions");
    assert.match(entry, /uses: \.\/\.github\/workflows\/application-native-regressions\.yml/);
    const impact = "    if: ${{ needs.impact.outputs.application == 'true' }}\n";
    assert.ok(entry.includes(impact), "native owner uses the validated application impact receipt");
    assert.doesNotMatch(entry.replace(impact, ""), /^    if:|continue-on-error|github\.event_name|github\.ref/m);
    assert.match(candidate, /^  workflow_call:/m);
    for (const name of ["remaining-browser-regressions", "macos-arm-regressions",
      "linux-native-regressions", "macos-intel-publication-regressions", "macos-mounted-resource-passes"]) {
      const job = jobSource(candidate, name);
      assert.doesNotMatch(job, /^    if:|github\.event_name|github\.ref/m,
        `${name}: native coverage cannot silently skip for its caller event`);
    }
  }
  verifyExplicitNativeOwner(ci, native);
  for (const expression of ["false", "github.event_name == 'push'", "needs.impact.outputs.runtime == 'true'"])
    assert.throws(() => verifyExplicitNativeOwner(ci.replace(
      "if: ${{ needs.impact.outputs.application == 'true' }}\n    uses: ./.github/workflows/application-native-regressions.yml",
      `if: \${{ ${expression} }}\n    uses: ./.github/workflows/application-native-regressions.yml`), native));
  assert.throws(() => verifyExplicitNativeOwner(ci.replace(
    "  native-regressions:\n", "  native-regressions:\n    if: github.ref == 'refs/heads/main'\n"), native));
  assert.throws(() => verifyExplicitNativeOwner(ci, native.replace(
    "  linux-native-regressions:\n", "  linux-native-regressions:\n    if: github.event_name == 'push'\n")));
  assert.throws(() => verifyExplicitNativeOwner(ci, native.replace("  workflow_call:\n", "")));
  assert.match(native, /branches: \[fix\/full-application-regressions-20261021\]/);
  const job = jobSource(native, "linux-native-regressions");
  const nativeCommand = nodeXvfb + " npm test";
  verifyElectronDependency(job, job.indexOf(nativeCommand));
  for (const mutation of [
    "npm test",
    nativeCommand.replace("1280x1024x24", "800x600x24"),
    nativeCommand.replace(" npm test", " -ac npm test"),
  ]) {
    const changed = job.replace(nativeCommand, mutation);
    assert.throws(() => verifyElectronDependency(changed, changed.indexOf(nativeCommand)));
  }
  assert.doesNotMatch(job, /continue-on-error|\|\|\s*true/);
});

test("small macOS runner bounds file workers without narrowing the full test inventory", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/application.yml", import.meta.url), "utf8");
  const node = jobSource(workflow, "macos-node");
  verifyIntelTestDependencies(node);
  assert.match(node, /npm test -- --test-concurrency=1 --test-shard=\$\{\{ matrix.shard \}\}\/4\n/);
  assert.doesNotMatch(node, /npm test -- .*\.test\.ts/);
});

test("complete macOS inventory leaves bounded room for native validation and cleanup", () => {
  function verifyBudget(source) {
    const desktop = jobSource(source, "desktop");
    verifyIntelTestDependencies(desktop);
    const minutes = Number(/^    timeout-minutes: (\d+)$/m.exec(desktop)?.[1]);
    assert.equal(minutes, 120, "native acceptance retains the existing job budget");
    const node = jobSource(source, "macos-node");
    assert.match(node, /timeout-minutes: 90/);
    assert.match(node, /fail-fast: false/);
    assert.match(node, /shard: \[1, 2, 3, 4\]/);
    assert.match(node, /npm test -- --test-concurrency=1 --test-shard=\$\{\{ matrix.shard \}\}\/4\n/);
    assert.ok(node.includes('--shard "${{ matrix.shard }}/4" --total 4 --commit "$GITHUB_SHA"'));
    assert.match(node, /MORPHZ_TEST_COVERAGE_LOG="\$RUNNER_TEMP\/mac-node-shard-\$\{\{ matrix.shard \}\}\.log"/);
    assert.doesNotMatch(node, /\|\s*tee|continue-on-error/);
    assert.doesNotMatch(node, /npm test -- .*\.test\.ts|--test-name-pattern|--test-skip-pattern/);
    const complete = jobSource(source, "macos");
    assert.match(desktop, /name: Embedded Desktop native \(macOS\)/);
    assert.match(complete, /name: Embedded Desktop \(macOS\)/);
    assert.match(complete, /needs: \[impact, macos-node, desktop\]/);
    assert.match(complete, /if: \$\{\{ always\(\) && needs\.impact\.outputs\.application == 'true' \}\}/);
    assert.match(complete, /test "\$NODE_RESULT" = success/);
    assert.match(complete, /test "\$NATIVE_RESULT" = success/);
    assert.match(complete, /verify-application-node-shards\.py verify --total 4 --commit "\$GITHUB_SHA"/);
    assert.match(node, /verify-application-node-shards\.py capture/);
    assert.match(node, /id: coverage/);
    assert.ok(node.includes('--github-output "$GITHUB_OUTPUT"'));
    assert.doesNotMatch(node, /actions\/upload-artifact/);
    assert.doesNotMatch(complete, /actions\/download-artifact|--directory/);
    for (const index of [1, 2, 3, 4]) {
      assert.ok(node.includes(`report_${index}: \${{ steps.coverage.outputs.report_${index} }}`));
      assert.ok(complete.includes(`MACOS_NODE_REPORT_${index}: \${{ needs.macos-node.outputs.report_${index} }}`));
    }
    for (const command of [
      "npm run test:embedded",
      "npm run test:platform-embedded-desktop",
      "npm run test:platform-desktop",
      "npm run test:draft-restart",
      "npm run test:reader-ocr",
      "npm run test:reader-stability",
    ])
      assert.ok(desktop.includes(command), `missing ${command}`);
  }
  verifyBudget(workflow);
  const desktop = jobSource(workflow, "desktop");
  for (const changed of [
    desktop.replace("timeout-minutes: 120", "timeout-minutes: 90"),
    desktop.replace("timeout-minutes: 120", "timeout-minutes: 360"),
    desktop.replace("npm run test:reader-stability", "echo omitted"),
    desktop.replace("npm run test:draft-restart", "echo omitted"),
  ])
    assert.throws(() => verifyBudget(workflow.replace(desktop, changed)));
  const node = jobSource(workflow, "macos-node");
  for (const changed of [
    node.replace("shard: [1, 2, 3, 4]", "shard: [1, 2, 3]"),
    node.replace("fail-fast: false", "fail-fast: true"),
    node.replace("--test-shard=${{ matrix.shard }}/4", "tests/only-one.test.ts"),
    node.replace("--test-shard=${{ matrix.shard }}/4", "--test-shard=${{ matrix.shard }}/4 --test-name-pattern=one"),
    node.replace("--total 4", "--total 2"),
    node.replace("verify-application-node-shards.py capture", "echo omitted"),
    node.replace("MORPHZ_TEST_COVERAGE_LOG=", "OMITTED_LOG="),
    node.replace('--github-output "$GITHUB_OUTPUT"', "--omitted-output"),
    node.replace("steps.coverage.outputs.report_2", "steps.coverage.outputs.report_1"),
    node.replace("steps.coverage.outputs.report_4", "steps.coverage.outputs.report_3"),
    node.replace("--test-shard=${{ matrix.shard }}/4\n", "--test-shard=${{ matrix.shard }}/4 | tee ignored.log\n"),
  ]) assert.throws(() => verifyBudget(workflow.replace(node, changed)));
  const complete = jobSource(workflow, "macos");
  for (const changed of [
    complete.replace("needs: [impact, macos-node, desktop]", "needs: [impact, desktop]"),
    complete.replace("always() && needs.impact.outputs.application == 'true'", "needs.impact.outputs.application == 'true'"),
    complete.replace('test "$NODE_RESULT" = success', "true"),
    complete.replace('test "$NATIVE_RESULT" = success', "true"),
    complete.replace("verify-application-node-shards.py verify", "echo omitted"),
    complete.replace("--total 4", "--total 2"),
    complete.replace("needs.macos-node.outputs.report_2", "needs.macos-node.outputs.report_1"),
    complete.replace("needs.macos-node.outputs.report_4", "needs.macos-node.outputs.report_3"),
  ]) assert.throws(() => verifyBudget(workflow.replace(complete, changed)));
});

function verifyPostgres16Runner(source, job) {
  const body = jobSource(source, job);
  assert.match(body, /runs-on: ubuntu-24\.04(?:\s|$)/);
  assert.match(body, /apt-get install -y postgresql-16 postgresql-client-16/);
}

test("PostgreSQL 16 inventories keep their proven Ubuntu image instead of a moving alias", () => {
  const native = readFileSync(new URL("../../.github/workflows/application-native-regressions.yml", import.meta.url), "utf8");
  for (const [source, job] of [
    [workflow, "web-node"],
    [workflow, "web-browser"],
    [workflow, "storage-postgres"],
    [workflow, "cognitive-runtime-contract"],
    [workflow, "runtime-contract"],
    [native, "linux-native-regressions"],
  ]) {
    verifyPostgres16Runner(source, job);
    const body = jobSource(source, job);
    assert.throws(() => verifyPostgres16Runner(source.replace(body, body.replace("runs-on: ubuntu-24.04", "runs-on: ubuntu-latest")), job));
    assert.throws(() => verifyPostgres16Runner(source.replace(body, body.replace("postgresql-16 postgresql-client-16", "postgresql")), job));
  }
});

test("the Linux Runtime artifact producer and isolated browser checks use the same Ubuntu baseline", () => {
  const native = readFileSync(new URL("../../.github/workflows/application-native-regressions.yml", import.meta.url), "utf8");
  const verify = (source, job) =>
    assert.match(jobSource(source, job), /^    runs-on: ubuntu-24\.04$/m);
  for (const [source, job] of [
    [workflow, "runtime-build"],
    [native, "remaining-browser-regressions"],
  ]) {
    verify(source, job);
    const body = jobSource(source, job);
    assert.throws(() =>
      verify(source.replace(body, body.replace("ubuntu-24.04", "ubuntu-latest")), job),
    );
  }
});

test("Intel signature and native Notes regressions keep five complete real passes", () => {
  const source = readFileSync(new URL("../../.github/workflows/application-native-regressions.yml", import.meta.url), "utf8");
  function verify(candidate) {
    const job = jobSource(candidate, "macos-intel-publication-regressions");
    verifyIntelTestDependencies(job);
    assert.match(job, /runs-on: macos-26-intel/);
    assert.match(job, /^    timeout-minutes: 35$/m);
    assert.match(job, /for round in 1 2 3 4 5; do/);
    assert.match(job, /MORPHZ_TEST_REQUIRED_CAPABILITIES: postgres/);
    assert.match(job, /npm test -- --test-concurrency=1 tests\/desktop-bundle-native\.test\.ts tests\/cognitive-notes-native-production\.test\.ts/);
    verifyElectronDependency(job, job.indexOf("npm test"));
    assert.ok(job.indexOf("scripts/prepare-cognitive-author-dependencies.ts") < job.indexOf("npm test"));
    assert.doesNotMatch(job, /continue-on-error|\|\|\s*true|--test-name-pattern|--test-skip-pattern/);
  }
  verify(source);
  const job = jobSource(source, "macos-intel-publication-regressions");
  for (const changed of [job.replace("timeout-minutes: 35", "timeout-minutes: 20"),
    job.replace("for round in 1 2 3 4 5; do", "for round in 1; do"),
    job.replace("tests/desktop-bundle-native.test.ts tests/cognitive-notes-native-production.test.ts", "tests/desktop-bundle-native.test.ts"),
    job.replace(macChromium, "run: echo missing-browser"),
    job.replace(macPostgres, "run: echo missing-postgres"),
    job.replace("MORPHZ_TEST_REQUIRED_CAPABILITIES: postgres", "MORPHZ_TEST_REQUIRED_CAPABILITIES: none")])
    assert.throws(() => verify(source.replace(job, changed)));
});

test("Intel mounted resource and view regression keeps five complete passes and bounded original waits", () => {
  const source = readFileSync(new URL("../../.github/workflows/application-native-regressions.yml", import.meta.url), "utf8");
  const files = ["cognitive-document-view-mounted", "create-dialog-mounted", "exchange-reference-preparation-mounted", "object-annotations-mounted"];
  function verify(candidate) {
    const job = jobSource(candidate, "macos-mounted-resource-passes");
    verifyIntelTestDependencies(job);
    assert.match(job, /runs-on: macos-26-intel/);
    assert.match(job, /^    timeout-minutes: 35$/m);
    assert.match(job, /fail-fast: false/);
    assert.match(job, /pass: \[1, 2, 3, 4, 5\]/);
    assert.doesNotMatch(job, /^    if:|continue-on-error/m);
    const step = job.split("\n      - ").find(part => part.includes("name: Require this complete mounted resource and view pass without retries"));
    assert.ok(step);
    assert.match(step, /^        timeout-minutes: 20$/m);
    assert.match(step, /set -euo pipefail/);
    assert.match(step, /MORPHZ_TEST_REQUIRED_CAPABILITIES: postgres/);
    assert.ok(step.includes('test -x "${MORPHZ_TEST_POSTGRES_BIN_DIR:?}/postgres"'));
    assert.match(step, /npm test -- --test-concurrency=1/);
    assert.ok(step.includes('log="$RUNNER_TEMP/mounted-resource-pass-${{ matrix.pass }}.log"'));
    assert.ok(step.includes('MORPHZ_TEST_COVERAGE_LOG="$log"'));
    assert.match(step, /receipt\["unexpectedSkips"\] == \[\] and receipt\["optionalNotExecuted"\] == \[\]/);
    assert.match(step, /assert len\(selected\) == 4/);
    assert.match(step, /counts\["passed"\] == counts\["tests"\]/);
    assert.ok(step.includes('["failed", "cancelled", "skipped", "todo"]'));
    assert.doesNotMatch(step, /\|\s*tee/);
    for (const file of files) assert.ok(step.includes(`tests/${file}.test.ts \\\n`));
    assert.ok(job.indexOf("npm ci --prefix ../dashboard") >= 0 &&
      job.indexOf("npm ci --prefix ../dashboard") < job.indexOf("npm test"));
    verifyElectronDependency(job, job.indexOf("npm test"));
    assert.match(job, /if: \$\{\{ always\(\) && steps\.mounted-tests\.outcome != 'skipped' && steps\.mounted-tests\.outcome != '' \}\}/);
    assert.doesNotMatch(step, /--test-name-pattern|--test-skip-pattern|--grep|--shard|--retries|continue-on-error|\bif:|\|\||\buntil\b/);
    const gate = jobSource(candidate, "macos-mounted-resource-regressions");
    assert.match(gate, /needs: macos-mounted-resource-passes/);
    assert.ok(gate.includes("if: ${{ always() }}"));
    assert.ok(gate.includes('run: test "${{ needs.macos-mounted-resource-passes.result }}" = "success"'));
    assert.doesNotMatch(gate, /continue-on-error|\|\|/);
  }
  verify(source);
  const job = jobSource(source, "macos-mounted-resource-passes");
  for (const changed of [
    job.replace("timeout-minutes: 35", "timeout-minutes: 10"),
    job.replace("timeout-minutes: 35", "timeout-minutes: 360"),
    job.replace("timeout-minutes: 20", "timeout-minutes: 35"),
    job.replace("pass: [1, 2, 3, 4, 5]", "pass: [1]"),
    job.replace("fail-fast: false", "fail-fast: true"),
    ...files.map(file => job.replace(`tests/${file}.test.ts \\\n`, "")),
    job.replace("set -euo pipefail", "set -eu"),
    job.replace("--test-concurrency=1", "--test-concurrency=1 --test-name-pattern=fast"),
    job.replace("npm ci --prefix ../dashboard", "echo missing-dashboard"),
    job.replace(macChromium, "run: echo missing-browser"),
    job.replace(macPostgres, "run: echo missing-postgres"),
    job.replace("MORPHZ_TEST_REQUIRED_CAPABILITIES: postgres", "MORPHZ_TEST_REQUIRED_CAPABILITIES: none"),
    job.replace("MORPHZ_TEST_COVERAGE_LOG=", "OMITTED_LOG="),
    job.replace('> "$output" 2>&1', '| tee ignored.log'),
  ]) assert.throws(() => verify(source.replace(job, changed)));
  const gate = jobSource(source, "macos-mounted-resource-regressions");
  for (const changed of [gate.replace("needs: macos-mounted-resource-passes", "needs: omitted"),
    gate.replace("if: ${{ always() }}", "if: ${{ success() }}"),
    gate.replace('= "success"', '= "failure"'), gate.replace('run: test', 'run: echo')])
    assert.throws(() => verify(source.replace(gate, changed)));
});

test("Chromium only retries the same cache on a miss and always runs the locked installer", () => {
  const source = readFileSync(new URL("../../.github/actions/setup-macos-test-chromium/action.yml", import.meta.url), "utf8");
  const verify = (action) => {
    const [, select, restore, recover, install, ready, ...extra] = action.split(/^    - name: /m);
    assert.deepEqual(extra, []);
    assert.match(select, /PLAYWRIGHT_BROWSERS_PATH=%s\/morphz-ci-playwright/);
    assert.match(restore, /id: browsers\n      uses: actions\/cache\/restore@[0-9a-f]{40}/);
    assert.match(recover, /uses: actions\/cache@[0-9a-f]{40}/);
    assert.equal(restore.match(/@([0-9a-f]{40})/)[1], recover.match(/@([0-9a-f]{40})/)[1]);
    assert.ok(recover.includes("if: ${{ !steps.browsers.outputs.cache-matched-key || steps.browsers.outputs.cache-matched-key != steps.browsers.outputs.cache-primary-key }}"));
    for (const step of [restore, recover]) {
      assert.ok(step.includes('SEGMENT_DOWNLOAD_TIMEOUT_MINS: "2"'));
      assert.ok(step.includes("path: ${{ runner.temp }}/morphz-ci-playwright"));
      assert.ok(step.includes("key: morphz-ci-playwright-macos-26-${{ runner.arch }}-${{ hashFiles('application/package-lock.json') }}\n"));
    }
    assert.doesNotMatch(restore + install, /\bif:/);
    assert.match(install, /^      run: npx --no-install playwright install chromium$/m);
    assert.ok(ready);
    assert.doesNotMatch(ready, /\bif:|continue-on-error/);
    assert.match(ready, /^      run: node scripts\/test-chromium-ready\.mjs$/m);
  };
  verify(source);
  for (const change of [
    source.replace("actions/cache/restore@", "actions/cache@"),
    source.replace("!steps.browsers.outputs.cache-matched-key", "true"),
    source.replace("runner.arch", "runner.os"),
    source.replace("run: npx", "if: false\n      run: npx"),
    source.replace("node scripts/test-chromium-ready.mjs", "echo not ready"),
    source.replace("run: node scripts/test-chromium-ready.mjs", "if: false\n      run: node scripts/test-chromium-ready.mjs"),
  ]) assert.throws(() => verify(change));
});

test("Intel setup installs the pinned dependencies, never a broad or unchecked fallback", () => {
  const browser = readFileSync(new URL("../../.github/actions/setup-macos-test-chromium/action.yml", import.meta.url), "utf8");
  const postgres = readFileSync(new URL("../../.github/actions/setup-macos-test-postgres/action.yml", import.meta.url), "utf8");
  const stage = readFileSync(new URL("../../scripts/setup-macos-test-postgres.sh", import.meta.url), "utf8");
  assert.ok(browser.includes("macos-26-${{ runner.arch }}-${{ hashFiles('application/package-lock.json') }}"));
  assert.match(browser, /run: npx --no-install playwright install chromium/);
  assert.doesNotMatch(browser, /restore-keys:|--only-shell|--no-shell|cache-hit|continue-on-error/);
  assert.ok(postgres.includes("Postgres-2.9.7-16.dmg"));
  assert.doesNotMatch(postgres, /restore-keys:|cache-hit|continue-on-error/);
  assert.match(stage, /digest=[0-9a-f]{64}\n/);
  assert.match(stage, /shasum -a 256 --check --status/);
  assert.ok(stage.indexOf('verify_image "$work/$asset"') < stage.indexOf("hdiutil attach"));
  assert.match(stage, /hdiutil attach "[^"]+" -nobrowse -readonly -mountpoint "\$mount"/);
  assert.doesNotMatch(stage, /hdiutil[^\n]*(-quiet|-force|-noverify)/);
  assert.match(stage, /for command in postgres initdb pg_ctl psql pg_dump pg_restore;/);
  assert.match(stage, /MORPHZ_TEST_POSTGRES_BIN_DIR=%s\/bin/);
});

test("PostgreSQL staging recovers disk failures but never publishes an invalid fixture", () => {
  const script = fileURLToPath(new URL("../setup-macos-test-postgres.sh", import.meta.url));
  const asset = "Postgres-2.9.7-16.dmg";
  const digest = "cdd4023c68cd0a21b8de6ac7c6e325097182a44e60ab037531ba5ac713274661";
  const fixtureDir = mkdtempSync(join(tmpdir(), "morphz-postgres-setup-"));
  try {
    const bin = join(fixtureDir, "bin");
    mkdirSync(bin);
    const tool = (name, lines) => writeFileSync(join(bin, name), [
      "#!/usr/bin/env bash", "set -eu", ...lines, "",
    ].join("\n"), { mode: 0o700 });
    tool("shasum", [
      'test "$*" = "-a 256 --check --status"',
      'IFS= read -r entry',
      'prefix="$FIXTURE_CHECKSUM  "',
      '[[ "$entry" == "$prefix"* ]]',
      'file="${entry#"$prefix"}"',
      '[[ "$(cat "$file")" == verified ]]',
    ]);
    tool("curl", [
      'until [[ "$1" == --output ]]; do shift; done',
      'echo fetched >> "$FIXTURE_TRACE"',
      'printf %s corrupt > "$2"',
    ]);
    tool("sleep", ['test "$*" = 2']);
    tool("hdiutil", [
      'printf "%s\\n" "$1" >> "$FIXTURE_TRACE"',
      'if [[ "$1" == attach ]]; then',
      '  [[ "$2" == "$RUNNER_TEMP/morphz-ci-postgres/$FIXTURE_ASSET" ]]',
      '  [[ "$3 $4 $5" == "-nobrowse -readonly -mountpoint" ]]',
      '  test -d "$6"; test ! -e "$FIXTURE_MOUNT"',
      '  if [[ "$FIXTURE_CASE" == attach-always ]]; then echo "attach diagnostic" >&2; exit 19; fi',
      '  touch "$FIXTURE_MOUNT"',
      '  if [[ "$FIXTURE_CASE" == attach-once ]] && [[ "$(grep -c "^attach$" "$FIXTURE_TRACE")" == 1 ]]; then',
      '    echo "attach mounted but returned failure" >&2; exit 19',
      '  fi',
      'else',
      '  [[ "$1" == detach ]]; test -d "$2"; test -f "$FIXTURE_MOUNT"',
      '  if [[ "$FIXTURE_CASE" == detach-once ]] && [[ "$(grep -c "^detach$" "$FIXTURE_TRACE")" == 1 ]]; then',
      '    echo "detach diagnostic" >&2; exit 20',
      '  fi',
      '  rm "$FIXTURE_MOUNT"',
      'fi',
    ]);
    tool("stat", [
      '[[ "$1 $2" == "-f %d" ]]',
      'if [[ "$3" == */volume && -f "$FIXTURE_MOUNT" ]]; then echo 2; else echo 1; fi',
    ]);
    tool("postgres-tool", [
      'test "$*" = --version',
      'name="${0##*/}"; version=16.16',
      'if [[ "$FIXTURE_CASE" == bad-version && "$name" == pg_restore ]]; then version=16.15; fi',
      'printf "%s (PostgreSQL) %s (Postgres.app)\\n" "$name" "$version"',
    ]);
    tool("ditto", [
      'test -f "$FIXTURE_MOUNT"',
      '[[ "$1" == */volume/Postgres.app/Contents/Versions/16 ]]',
      'echo copy >> "$FIXTURE_TRACE"',
      'mkdir -p "$2/bin"',
      'for command in postgres initdb pg_ctl psql pg_dump pg_restore; do cp "$FIXTURE_STUB" "$2/bin/$command"; done',
    ]);
    for (const [scenario, status, trace, diagnostic] of [
      ["attach-once", 0, "attach detach attach copy detach", /attach mounted but returned failure[\s\S]*retrying once/],
      ["detach-once", 0, "attach copy detach detach", /detach diagnostic[\s\S]*retrying once/],
      ["attach-always", 19, "attach attach", /attach diagnostic[\s\S]*retrying once[\s\S]*attach diagnostic/],
      ["bad-version", 1, "attach copy detach", /Unexpected PostgreSQL version: pg_restore \(PostgreSQL\) 16\.15/],
      ["bad-digest", 1, "fetched", /Checksum verification failed/],
    ]) {
      const root = join(fixtureDir, scenario + " with spaces");
      const cache = join(root, "morphz-ci-postgres");
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, asset), scenario === "bad-digest" ? "corrupt" : "verified");
      const githubEnv = join(root, "github-env");
      const tracePath = join(root, "trace");
      const mountPath = join(root, "mounted");
      const result = spawnSync("bash", [script], {
        encoding: "utf8",
        env: {
          ...process.env,
          RUNNER_TEMP: root,
          GITHUB_ENV: githubEnv,
          FIXTURE_TRACE: tracePath,
          FIXTURE_MOUNT: mountPath,
          FIXTURE_CASE: scenario,
          FIXTURE_STUB: join(bin, "postgres-tool"),
          FIXTURE_ASSET: asset,
          FIXTURE_CHECKSUM: digest,
          PATH: [bin, process.env.PATH].join(delimiter),
        },
      });
      assert.ifError(result.error);
      assert.equal(result.status, status, result.stderr);
      assert.match(result.stderr, diagnostic);
      assert.equal(readFileSync(tracePath, "utf8").trim().split("\n").join(" "), trace);
      assert.equal(existsSync(mountPath), false, scenario);
      assert.equal(existsSync(githubEnv), status === 0, scenario);
      if (!status) {
        const binding = readFileSync(githubEnv, "utf8");
        assert.match(binding, /^MORPHZ_TEST_POSTGRES_BIN_DIR=.*\/setup\.[^\/]+\/postgres16\/bin\n$/);
        assert.ok(existsSync(join(binding.trimEnd().split("=")[1], "pg_restore")));
      }
    }
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});
