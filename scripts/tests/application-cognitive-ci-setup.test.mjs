import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflow = readFileSync(new URL("../../.github/workflows/application.yml", import.meta.url), "utf8");
const native = readFileSync(new URL("../../.github/workflows/application-native-regressions.yml", import.meta.url), "utf8");
const diagnostics = readFileSync(new URL("../../.github/workflows/conversation-performance-diagnostics.yml", import.meta.url), "utf8");
const cacheAction = readFileSync(new URL("../../.github/actions/select-cognitive-npm-cache/action.yml", import.meta.url), "utf8");
const preparation = "npm exec --offline -- tsx scripts/prepare-cognitive-author-dependencies.ts --offline";
const cache = "uses: ./.github/actions/select-cognitive-npm-cache";
const jobs = ["web-node", "web-browser", "storage-postgres", "macos-node", "desktop", "cognitive-runtime-contract"];

function jobSource(source, name) {
  const header = `\n  ${name}:\n`;
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `missing ${name} job`);
  const tail = source.slice(start + header.length);
  const next = tail.search(/^  [a-z][a-z0-9-]*:\s*$/m);
  return next === -1 ? tail : tail.slice(0, next);
}

function verify(source) {
  for (const name of jobs) {
    const job = jobSource(source, name);
    const steps = job.indexOf("    steps:\n");
    assert.ok(steps > 0, `${name}: steps missing`);
    assert.doesNotMatch(job.slice(0, steps), /\$\{\{\s*runner\./, `${name}: runner context is unavailable in job env`);
    const cacheSetup = job.indexOf(cache, steps);
    assert.ok(cacheSetup > steps, `${name}: job-local cache setup missing`);
    const install = job.indexOf("      - run: npm ci\n", steps);
    const prepare = job.indexOf(preparation, steps);
    assert.ok(install > cacheSetup && prepare > install, `${name}: prepare must follow cache setup and npm ci`);
    assert.equal(job.split(preparation).length, 2, `${name}: prepare exactly once`);
    const firstConsumer = name === "cognitive-runtime-contract"
      ? job.indexOf("npm exec --offline -- node scripts/ci-cognitive-runtime.mjs", steps)
      : name === "web-browser" ? job.indexOf("npm run test:e2e", steps) : job.search(/\bnpm test\b/);
    assert.ok(firstConsumer > prepare, `${name}: prepare before independent consumers`);
    if (["web-node", "storage-postgres", "macos-node", "desktop"].includes(name)) {
      const dashboard = job.indexOf("npm ci --prefix ../dashboard", steps);
      assert.ok(dashboard > install && dashboard < firstConsumer, `${name}: actual Dashboard component dependencies must precede the full Node inventory`);
      const dashboardStep = job.slice(job.lastIndexOf("      - ", dashboard), job.indexOf("\n      - ", dashboard));
      assert.doesNotMatch(dashboardStep, /\bif:|continue-on-error|\|\|/);
      assert.match(job.slice(steps, cacheSetup),
        /cache-dependency-path: \|\n +application\/package-lock\.json\n +dashboard\/package-lock\.json\n/,
        `${name}: cache keys cover both application and Dashboard dependency locks`);
      assert.match(dashboardStep,
        /timeout-minutes: 8\n +run: npm ci --prefix \.\.\/dashboard --prefer-offline --fetch-retries=4 --fetch-retry-mintimeout=5000 --fetch-retry-maxtimeout=20000 --fetch-timeout=90000\s*$/,
        `${name}: only bounded registry recovery may precede the full tests`);
    }
    // Do not fix a cold cache failure by giving the test process a network
    // fallback or by making the dependency-preparation failure non-fatal.
    const preparationStep = job.slice(job.lastIndexOf("      - ", prepare), job.indexOf("\n      - ", prepare));
    assert.doesNotMatch(preparationStep, /continue-on-error|\|\|\s*true/);
  }
}

test("all full application and cognitive Runtime jobs verify independent consumers offline from the job's locked cache", () => {
  verify(workflow);
});

test("every ancillary cognitive fixture selects the job's archive cache and prepares offline", () => {
  for (const source of [native, diagnostics]) {
    const lanes = source.split(/^  [a-z][a-z0-9-]*:\s*$/m).filter((job) =>
      job.includes("scripts/prepare-cognitive-author-dependencies.ts"),
    );
    assert.equal(lanes.length, source === native ? 3 : 1);
    for (const lane of lanes) {
      const select = lane.indexOf(cache);
      const install = lane.indexOf("run: npm ci");
      const prepare = lane.indexOf(preparation);
      assert.ok(select >= 0 && install > select && prepare > install);
      assert.equal(lane.match(/scripts\/prepare-cognitive-author-dependencies\.ts/g)?.length, 1);
    }
  }
});

test("cache setup writes exactly the path selected by npm, including spaces", (context) => {
  const command = cacheAction.split("      run: |\n")[1].trim().replace(/^ {8}/gm, "");
  // GITHUB_ENV is a regular runner-owned file. /dev/stdout can point at
  // a non-reopenable child-process socket on Linux.
  const fixture = mkdtempSync(join(tmpdir(), "morphz-cognitive-cache-env-"));
  context.after(() => rmSync(fixture, { recursive: true, force: true }));
  const githubEnv = join(fixture, "github env");
  execFileSync("bash", ["-euc", `
    npm() {
      test "$*" = "config get cache"
      printf '%s\\n' '/fixture/runner npm cache'
    }
    ${command}
  `], { encoding: "utf8", env: { GITHUB_ENV: githubEnv } });
  assert.equal(readFileSync(githubEnv, "utf8"), "MORPHZ_TEST_COGNITIVE_NPM_CACHE=/fixture/runner npm cache\n");
});

for (const name of jobs) {
  test(`${name}: removing preparation or moving it after consumers is rejected`, () => {
    const job = jobSource(workflow, name);
    assert.throws(() => verify(workflow.replace(job, job.replace(preparation, "echo missing"))), /prepare/);
    assert.throws(() => verify(workflow.replace(job, job.replace(preparation, preparation.replace(/ --offline$/, "")))), /prepare/);
    assert.throws(() => verify(workflow.replace(job, job.replace(cache, "echo missing"))), /cache setup missing/);
    assert.throws(() => verify(workflow.replace(job, job.replace(preparation, "echo too-late") + `\n        run: ${preparation}\n`)), /before independent consumers/);
  });
}

for (const name of ["web-node", "storage-postgres", "macos-node", "desktop"]) {
  test(`${name}: missing cross-surface dependencies cannot reach the full Node inventory`, () => {
    const job = jobSource(workflow, name);
    assert.throws(() => verify(workflow.replace(job, job.replace("npm ci --prefix ../dashboard", "echo omitted"))), /Dashboard component dependencies/);
  });
  test(`${name}: dropping the Dashboard cache identity or bounded download setup is rejected`, () => {
    const job = jobSource(workflow, name);
    assert.throws(() => verify(workflow.replace(job, job.replace("            dashboard/package-lock.json\n", ""))), /cache keys cover/);
    assert.throws(() => verify(workflow.replace(job, job.replace("--fetch-retries=4", "--fetch-retries=0"))), /only bounded registry recovery/);
  });
}
