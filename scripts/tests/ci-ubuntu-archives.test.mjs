import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const action = new URL("../../.github/actions/use-ubuntu-ci-archives/", import.meta.url);
const setup = "      - uses: ./.github/actions/use-ubuntu-ci-archives\n";
const workflows = [
  "application", "application-native-regressions", "ci",
  "linux-sandbox-service", "session-io", "conversation-performance-diagnostics",
];

test("every Linux APT or Playwright dependency job sets up Ubuntu archives before its first use", () => {
  for (const name of workflows) {
    const source = readFileSync(new URL("../../.github/workflows/" + name + ".yml", import.meta.url), "utf8");
    const jobs = source.split(/^  [a-z][a-z0-9-]*:\n/m).filter((job) =>
      /\bapt-get (?:update|install)\b|playwright install --with-deps\b/.test(job));
    assert.ok(jobs.length > 0, name);
    for (const job of jobs) {
      assert.match(job, /^    runs-on: ubuntu-/m);
      const checkout = job.indexOf("uses: actions/checkout@");
      const firstApt = job.search(/\bapt-get (?:update|install)\b|playwright install --with-deps\b/);
      assert.ok(checkout >= 0 && job.indexOf(setup) > checkout && job.indexOf(setup) < firstApt, name);
      assert.equal(job.split(setup).length, 2, name);
    }
  }
});

test("the hosted-only setup installs just the archive selection, without changing APT trust", () => {
  const command = readFileSync(new URL("action.yml", action), "utf8").split("      run: |\n")[1].replace(/^ {8}/gm, "");
  const fixture = [
    "test() {",
    "  case \"$*\" in",
    "    '-s /etc/apt/sources.list.d/ubuntu.sources'|'-r /usr/share/keyrings/ubuntu-archive-keyring.gpg')",
    "      [[ \${FIXTURE_ARCHIVE_MISSING:-0} == 0 ]] ;;",
    "    *) builtin test \"$@\" ;;",
    "  esac",
    "}",
    "sudo() {",
    "  [[ $# == 10 && \"$1\" == install && \"$2\" == -o && \"$3\" == root && \"$4\" == -g && \"$5\" == root && \"$6\" == -m && \"$7\" == 0644 && \"$8\" == -- ]]",
    "  [[ \"\${10}\" == /etc/apt/apt.conf.d/zz-morphz-ci-ubuntu-archives ]]",
    "  awk '!/^\\/\\//' \"$9\"",
    "}",
  ].join("\n");
  const run = (overrides = {}) => spawnSync("bash", ["-euo", "pipefail", "-c", fixture + "\n" + command], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_ACTIONS: "true",
      RUNNER_ENVIRONMENT: "github-hosted",
      RUNNER_OS: "Linux",
      GITHUB_ACTION_PATH: fileURLToPath(action).replace(/\/$/, ""),
      ...overrides,
    },
  });
  const hosted = run();
  assert.equal(hosted.status, 0, hosted.stderr);
  assert.equal(hosted.stdout, [
    'Dir::Etc::sourcelist "/etc/apt/sources.list.d/ubuntu.sources";',
    'Dir::Etc::sourceparts "-";',
    "",
  ].join("\n"));
  for (const overrides of [
    { RUNNER_ENVIRONMENT: "self-hosted" }, { GITHUB_ACTIONS: "" },
    { RUNNER_OS: "macOS" }, { FIXTURE_ARCHIVE_MISSING: "1" },
  ]) {
    const refused = run(overrides);
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, "");
  }
});
