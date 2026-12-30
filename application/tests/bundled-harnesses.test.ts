import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  defaultBundledSkillsDir,
  defaultHarnessesDir,
  installBundledHarnesses,
  listBundledHarnesses,
  parseManifestRef,
} = require("../apps/desktop/bundled-harnesses.cjs") as {
  parseManifestRef: (source: string) => { id: string; version: string } | null;
  defaultHarnessesDir: () => string;
  defaultBundledSkillsDir: () => string;
  listBundledHarnesses: (dir?: string) => Array<{
    filename: string;
    id: string;
    version: string;
    source: string;
  }>;
  installBundledHarnesses: (opts: {
    url: string;
    operatorToken: string;
    harnessesDir?: string;
    fetchImpl?: typeof fetch;
    logger?: { warn: (...args: unknown[]) => void };
  }) => Promise<{
    installed: string[];
    skipped: string[];
    failed: Array<{ key: string; status: number; message: string }>;
  }>;
};

test("bundled-harnesses idempotently skips installed harnesses, installs missing ones, and fails safely", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-bundled-harnesses-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "legacy"), { recursive: true });
  writeFileSync(
    join(dir, "alpha.hns"),
    `(manifest (id alpha.pack) (version "1.0.0") (title "Alpha"))`,
  );
  writeFileSync(
    join(dir, "beta.hns"),
    `(manifest (id beta.pack) (version "2.1.0") (title "Beta"))`,
  );
  writeFileSync(
    join(dir, "legacy", "ignored.hns"),
    `(manifest (id legacy.pack) (version "0.1.0") (title "Legacy"))`,
  );

  const bundles = listBundledHarnesses(dir);
  assert.deepEqual(
    bundles.map((b) => `${b.id}@${b.version}`),
    ["alpha.pack@1.0.0", "beta.pack@2.1.0"],
  );
  assert.deepEqual(parseManifestRef(bundles[0]!.source), {
    id: "alpha.pack",
    version: "1.0.0",
  });

  const requests: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const reqUrl = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    requests.push({
      url: reqUrl,
      method,
      auth: headers.get("Authorization"),
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    if (method === "GET") {
      return new Response(
        JSON.stringify({
          harnesses: [{ id: "alpha.pack", version: "1.0.0" }],
          retained_harnesses: [],
        }),
        { status: 200 },
      );
    }
    const parsed = JSON.parse(String(init?.body)) as { source: string };
    assert.ok(parsed.source.includes("beta.pack"));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;

  const res = await installBundledHarnesses({
    url: "http://127.0.0.1:48190/",
    operatorToken: "op-secret",
    harnessesDir: dir,
    fetchImpl: fakeFetch,
  });
  assert.deepEqual(res.skipped, ["alpha.pack@1.0.0"]);
  assert.deepEqual(res.installed, ["beta.pack@2.1.0"]);
  assert.deepEqual(res.failed, []);
  assert.equal(requests[0]!.auth, "Bearer op-secret");
  assert.equal(requests[1]!.url, "http://127.0.0.1:48190/api/admin/harnesses");

  // Network/install errors never reject runtime startup
  const warnings: unknown[] = [];
  const failingFetch = (async () => {
    throw new Error("connection refused");
  }) as unknown as typeof fetch;
  const fallback = await installBundledHarnesses({
    url: "http://127.0.0.1:48190",
    operatorToken: "op-secret",
    harnessesDir: dir,
    fetchImpl: failingFetch,
    logger: { warn: (...args) => warnings.push(args) },
  });
  assert.equal(fallback.failed.length, 2);
  assert.ok(warnings.length >= 2);
});

test("repo bundled morphz.coding harness v1.4.0, legacy 1.0.0 archive, and 7 coding SKILL.md bundles are intact", () => {
  const harnessesDir = defaultHarnessesDir();
  const active = listBundledHarnesses(harnessesDir);
  const coding = active.find((h) => h.id === "morphz.coding");
  assert.ok(coding, "morphz.coding harness must be bundled at top level");
  assert.equal(coding.version, "1.4.0");
  assert.doesNotMatch(coding.source, /\b(git_read|git_status|git_diff|git_log|apply_patch)\b/);
  assert.ok(existsSync(join(harnessesDir, "legacy", "morphz-coding-1.3.0.hns")));
  assert.ok(existsSync(join(harnessesDir, "legacy", "morphz-coding-1.2.0.hns")));
  for (const toolName of [
    "exec",
    "edit",
    "diagnostics",
    "dev_server",
    "list_skills",
    "terminal",
  ]) {
    assert.ok(coding.source.includes(toolName), `morphz.coding must declare ${toolName}`);
  }
  assert.ok(
    existsSync(join(harnessesDir, "legacy", "morphz-coding-1.0.0.hns")),
    "legacy 1.0.0 archive must be preserved",
  );

  const skillsDir = defaultBundledSkillsDir();
  assert.ok(existsSync(skillsDir));
  const skillDirs = readdirSync(skillsDir).sort();
  assert.deepEqual(skillDirs, [
    "bugfix-tdd",
    "code-review-selfcheck",
    "feature-spec-plan",
    "git-worktree-workflow",
    "refactor-safe",
    "repo-onboarding",
    "test-and-debug",
  ]);
  for (const skill of skillDirs) {
    const body = readFileSync(join(skillsDir, skill, "SKILL.md"), "utf8");
    assert.doesNotMatch(body, /\b(git_read|git_status|git_diff|git_log|apply_patch)\b/);
    assert.match(body, new RegExp(`^---\\s*\\n[\\s\\S]*?name:\\s*${skill}\\b`), `${skill}/SKILL.md frontmatter name`);
    assert.match(body, /\ndescription:\s*.+/, `${skill}/SKILL.md frontmatter description`);
  }
});
