import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("documentation outputs ignore checkout dates and reject missing or invalid source dates", async (context) => {
  const fixture = await mkdtemp(join(tmpdir(), "morphz-doc-dates-"));
  context.after(() => rm(fixture, { recursive: true, force: true }));
  const website = join(fixture, "website");
  await mkdir(join(website, "scripts"), { recursive: true });
  await cp(new URL("../scripts/generate-docs.mjs", import.meta.url), join(website, "scripts/generate-docs.mjs"));
  await cp(new URL("../content", import.meta.url), join(website, "content"), { recursive: true });
  await cp(new URL("../../docs/standards", import.meta.url), join(fixture, "docs/standards"), { recursive: true });
  const generated = ["docs", "blog", "standards"].map((name) => join("lib", `${name}.generated.ts`));
  const generate = () =>
    execFileSync(process.execPath, ["scripts/generate-docs.mjs"], { cwd: website, stdio: "pipe" });
  const outputs = () => Promise.all(generated.map((file) => readFile(join(website, file), "utf8")));
  generate();
  const original = await outputs();
  assert.deepEqual(original, await Promise.all(
    generated.map((file) => readFile(new URL(`../${file}`, import.meta.url), "utf8")),
  ));
  for (const directory of [
    join(website, "content/docs/zh"),
    join(website, "content/docs/en"),
    join(fixture, "docs/standards"),
    join(fixture, "docs/standards/zh-CN"),
  ]) {
    for (const file of await readdir(directory, { withFileTypes: true })) {
      if (file.isFile()) await utimes(join(directory, file.name), 946684800, 946684800);
    }
  }
  generate();
  assert.deepEqual(await outputs(), original);
  const document = join(website, "content/docs/en/core-concepts.md");
  const source = await readFile(document, "utf8");
  await writeFile(document, source.replace(/^updated: .+\n/m, ""));
  assert.throws(generate, /updated must use YYYY-MM-DD/);
  await writeFile(document, source.replace(/^updated: .+$/m, "updated: 2026-02-30"));
  assert.throws(generate, /updated is not a calendar date/);
});
