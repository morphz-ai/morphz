import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { execFileSync } from "node:child_process";

const root = new URL("../../", import.meta.url);
const version = "11.0.10";
const selected = basename(process.cwd());
const workspaces = ["dashboard", "website"].includes(selected) ? [selected] : ["dashboard", "website"];

for (const workspace of workspaces) {
  const require = createRequire(new URL(`${workspace}/package.json`, root));
  test(`${workspace}: installed lint callers keep their supported matcher APIs on patched releases`, async () => {
    const matcher = require("minimatch");
    assert.equal(require("minimatch/package.json").version, version);
    const esm = await import(new URL(`${workspace}/node_modules/minimatch/dist/esm/index.js`, root));
    for (const [file, pattern, options, expected] of [
      ["src/file.ts", "src/**/*.ts", {}, true],
      ["src/file.js", "src/**/*.ts", {}, false],
      [".config.ts", "*.ts", {}, false],
      [".config.ts", "*.ts", { dot: true }, true],
      ["src/File.TS", "**/*.ts", { nocase: true }, true],
      ["src/file.ts", "*.ts", { matchBase: true }, true],
      ["src/file.tsx", "src/*.{ts,tsx}", {}, true],
      ["src/test.ts", "src/!(test).ts", {}, false],
      ["src/file.ts", "!src/*.js", {}, true],
    ]) {
      for (const actual of [matcher.minimatch(file, pattern, options),
        new matcher.Minimatch(pattern, options).match(file), esm.minimatch(file, pattern, options)])
        assert.equal(actual, expected, `${file}: ${pattern}`);
    }
    assert.deepEqual(matcher.match(["a.ts", "b.js"], "*.ts"), ["a.ts"]);
    assert.equal(matcher.defaults({ dot: true })(".config.ts", "*.ts"), true);
    if (workspace === "website") {
      for (const consumer of ["eslint", "eslint-plugin-react", "eslint-plugin-jsx-a11y"]) {
        const legacy = createRequire(require.resolve(consumer));
        assert.equal(legacy("minimatch/package.json").version, "3.1.5");
        assert.equal(legacy("minimatch")("src/file.ts", "src/**/*.ts"), true);
      }
    }
    const lock = JSON.parse(readFileSync(new URL(`${workspace}/package-lock.json`, root)));
    const instances = Object.entries(lock.packages).filter(([path]) => /(?:^|\/)node_modules\/minimatch$/.test(path));
    assert.ok(instances.length > 0);
    for (const [path, entry] of instances) {
      const expected = workspace === "website" && path !== "node_modules/minimatch" ? "3.1.5" : version;
      assert.equal(entry.version, expected, path);
      assert.equal(entry.resolved, `https://registry.npmjs.org/minimatch/-/minimatch-${expected}.tgz`, path);
      assert.match(entry.integrity, /^sha512-/, path);
    }
  });

  test(`${workspace}: upstream preprocessing rejects work above the configured bound`, () => {
    // Use a small, local pattern and a correspondingly small budget.
    const source = `const assert = require('node:assert/strict');
      const {Minimatch} = require(${JSON.stringify(require.resolve("minimatch"))});
      const options = {optimizationLevel:2, braceExpandMax:2};
      assert.equal(new Minimatch('src/**/*.ts', options).match('src/x.ts'), true);
      assert.throws(() => new Minimatch('**/../a/b/**/../c/d', options), RangeError);`;
    execFileSync(process.execPath, ["--eval", source], { timeout: 10_000, stdio: "pipe" });
  });
}
