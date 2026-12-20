import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalFiles } from "../packages/application/src/local-files.js";
import { WorkspaceCodeService } from "../packages/application/src/workspace-code-service.js";
import { DomainError, localAccess } from "../packages/core/src/model.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Morphz Test",
      GIT_AUTHOR_EMAIL: "test@morphz.local",
      GIT_COMMITTER_NAME: "Morphz Test",
      GIT_COMMITTER_EMAIL: "test@morphz.local",
    },
  });
}

test("WorkspaceCodeService enforces directory boundaries, pagination, SHA-256 CAS, git diff, and worktrees", async (t) => {
  const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), "morphz-ws-code-")));
  const repoDir = join(rootTmp, "repo");
  const wtDir = join(rootTmp, "repo-wt");
  const outsideFile = join(rootTmp, "secret-outside.txt");
  const plainDir = join(rootTmp, "plain");
  const storeFile = join(rootTmp, "local-files.json");

  mkdirSync(repoDir, { recursive: true });
  mkdirSync(plainDir, { recursive: true });
  writeFileSync(outsideFile, "do-not-leak\n");
  writeFileSync(join(plainDir, "hello.txt"), "plain folder\n");

  t.after(() => {
    rmSync(rootTmp, { recursive: true, force: true });
  });

  git(repoDir, "init", "-b", "main");
  writeFileSync(join(repoDir, ".gitignore"), "dist/\nignored.log\n");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(join(repoDir, "dist"), { recursive: true });
  mkdirSync(join(repoDir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Demo\nLine 2\n");
  writeFileSync(join(repoDir, "src", "index.ts"), "export const a = 1;\nexport const b = 2;\n");
  writeFileSync(join(repoDir, "dist", "out.js"), "ignored build\n");
  writeFileSync(join(repoDir, "ignored.log"), "ignored log\n");
  writeFileSync(join(repoDir, "node_modules", "pkg", "index.js"), "ignored nm\n");
  writeFileSync(join(repoDir, ".env"), "SECRET=123\n");
  git(repoDir, "add", ".gitignore", "README.md", "src/index.ts");
  git(repoDir, "commit", "-m", "initial");

  // Create linked worktree + branch commit, then go back and modify repoDir uncommitted
  git(repoDir, "worktree", "add", "-b", "feat/demo", wtDir);
  writeFileSync(join(wtDir, "src", "index.ts"), "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n");
  git(wtDir, "add", "src/index.ts");
  git(wtDir, "commit", "-m", "feature edit");

  // Uncommitted edit + untracked file + symlink escape + binary file inside repoDir
  writeFileSync(join(repoDir, "src", "index.ts"), "export const a = 42;\nexport const b = 2;\n");
  writeFileSync(join(repoDir, "src", "new-file.ts"), "export const fresh = true;\n");
  writeFileSync(join(repoDir, "bin.dat"), Buffer.from([0, 1, 2, 3]));
  symlinkSync(outsideFile, join(repoDir, "escape-link.txt"));

  const centerId = "11111111-1111-4111-8111-111111111111";
  const files = new LocalFiles(storeFile, centerId);
  const access = localAccess;
  const selected = files.selectDirectories(
    [repoDir, wtDir, plainDir],
    "proj-1",
    undefined,
    access,
  );
  const repoGrantRef = selected.find((item) => item.path === repoDir)!;
  const wtGrantRef = selected.find((item) => item.path === wtDir)!;
  const plainGrantRef = selected.find((item) => item.path === plainDir)!;

  // Existing local-files.read must still refuse read-write directory grants
  assert.throws(
    () => files.read(repoGrantRef.grantId, "README.md", "proj-1", access),
    (err: unknown) => err instanceof DomainError && err.code === "forbidden",
  );

  const repoGrant = files.resolveWorkspaceDirectoryGrant(
    repoGrantRef.grantId,
    "proj-1",
    undefined,
    access,
  );
  const wtGrant = files.resolveWorkspaceDirectoryGrant(
    wtGrantRef.grantId,
    "proj-1",
    undefined,
    access,
  );
  const plainGrant = files.resolveWorkspaceDirectoryGrant(
    plainGrantRef.grantId,
    "proj-1",
    undefined,
    access,
  );

  const service = new WorkspaceCodeService();

  // 1. Paginated listDir filters .git, node_modules, .gitignore, .env, symlinks
  const page1 = await service.listDir(repoGrant, { relativePath: "", limit: 2 });
  assert.equal(page1.entries.length, 2);
  assert.equal(page1.hasMore, true);
  assert.ok(page1.nextCursor);
  const page2 = await service.listDir(repoGrant, {
    relativePath: "",
    cursor: page1.nextCursor!,
    limit: 20,
  });
  const allRootNames = [...page1.entries, ...page2.entries].map((e) => e.name);
  assert.ok(allRootNames.includes("src"));
  assert.ok(allRootNames.includes("README.md"));
  assert.ok(!allRootNames.includes(".git"));
  assert.ok(!allRootNames.includes("node_modules"));
  assert.ok(!allRootNames.includes(".env"));
  assert.ok(!allRootNames.includes("dist"));
  assert.ok(!allRootNames.includes("ignored.log"));
  assert.ok(!allRootNames.includes("escape-link.txt"));

  // 2. Security containment rejections
  for (const forbidden of [".git/HEAD", ".env", "../secret-outside.txt", "escape-link.txt", "node_modules/pkg/index.js"]) {
    await assert.rejects(
      () => service.readFile(repoGrant, { relativePath: forbidden }),
      (err: unknown) => err instanceof DomainError && err.code === "forbidden",
    );
  }

  // 3. Bounded readFile + binary handling
  const slice1 = await service.readFile(repoGrant, {
    relativePath: "src/index.ts",
    startLine: 1,
    maxLines: 1,
  });
  assert.equal(slice1.content, "export const a = 42;");
  assert.equal(slice1.hasMoreLines, true);
  assert.equal(slice1.editable, true);
  assert.ok(slice1.sha256);

  const binSlice = await service.readFile(repoGrant, { relativePath: "bin.dat" });
  assert.equal(binSlice.binary, true);
  assert.equal(binSlice.content, null);
  assert.equal(binSlice.editable, false);

  // 4. SHA-256 CAS writeFile + conflict detection
  await assert.rejects(
    () =>
      service.writeFile(repoGrant, {
        relativePath: "src/index.ts",
        content: "stale write",
        expectedSha256: "0".repeat(64),
      }),
    (err: unknown) => err instanceof DomainError && err.code === "conflict",
  );
  const writeRes = await service.writeFile(repoGrant, {
    relativePath: "src/index.ts",
    content: "export const a = 99;\nexport const b = 2;\n",
    expectedSha256: slice1.sha256!,
  });
  assert.notEqual(writeRes.sha256, slice1.sha256);
  assert.equal(readFileSync(join(repoDir, "src", "index.ts"), "utf8"), "export const a = 99;\nexport const b = 2;\n");

  // 5. Git status + pagination + diff (uncommitted & untracked & branch) + worktrees
  const status1 = await service.gitStatus(repoGrant, { limit: 1 });
  assert.equal(status1.isGitRepo, true);
  assert.equal(status1.branch, "main");
  assert.equal(status1.isLinkedWorktree, false);
  assert.equal(status1.entries.length, 1);
  assert.equal(status1.hasMore, true);
  const status2 = await service.gitStatus(repoGrant, {
    cursor: status1.nextCursor!,
    limit: 10,
  });
  const statusPaths = [...status1.entries, ...status2.entries].map((e) => e.path);
  assert.ok(statusPaths.includes("src/index.ts"));
  assert.ok(statusPaths.includes("src/new-file.ts"));
  assert.ok(!statusPaths.includes(".env"));

  const diffModified = await service.gitDiff(repoGrant, {
    relativePath: "src/index.ts",
    mode: "uncommitted",
  });
  assert.match(diffModified.patch, /\+export const a = 99;/);
  assert.ok(diffModified.added >= 1 && diffModified.removed >= 1);

  const diffUntracked = await service.gitDiff(repoGrant, {
    relativePath: "src/new-file.ts",
    mode: "uncommitted",
  });
  assert.match(diffUntracked.patch, /\+export const fresh = true;/);

  const branchDiff = await service.gitDiff(wtGrant, {
    relativePath: "src/index.ts",
    mode: "branch",
    baseBranch: "main",
  });
  assert.match(branchDiff.patch, /\+export const c = 3;/);

  const wtList = await service.listWorktrees(wtGrant);
  assert.equal(wtList.isGitRepo, true);
  assert.equal(wtList.worktrees.length, 2);
  assert.ok(wtList.worktrees.some((w) => w.branch === "feat/demo" && w.isCurrent));

  // 6. Non-git directory graceful fallback
  const plainStatus = await service.gitStatus(plainGrant, {});
  assert.equal(plainStatus.isGitRepo, false);
  assert.deepEqual(plainStatus.entries, []);
  const plainWt = await service.listWorktrees(plainGrant);
  assert.equal(plainWt.isGitRepo, false);
  assert.deepEqual(plainWt.worktrees, []);
});

test("restoreSnapshot preserves regular files larger than MAX_SNAPSHOT_FILE_BYTES", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "morphz-code-large-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@morphz.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Morphz Test"], { cwd: repoDir });
  writeFileSync(join(repoDir, "small.txt"), "v1\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });

  // Create a regular file exceeding the 5 MiB shadow-snapshot limit.
  const largePath = join(repoDir, "large-asset.bin");
  const largeBytes = Buffer.alloc(5 * 1024 * 1024 + 1024, 0x42);
  writeFileSync(largePath, largeBytes);

  const service = new WorkspaceCodeService();
  const snap = await service.captureShadowSnapshot(repoDir, "refs/morphz/checkpoints/pre-large");
  assert.equal(snap.isGitRepo, true);

  writeFileSync(join(repoDir, "small.txt"), "v2\n", "utf8");
  writeFileSync(join(repoDir, "temp-small.txt"), "delete-me\n", "utf8");

  await service.restoreSnapshot(
    repoDir,
    "refs/morphz/checkpoints/pre-large",
    "refs/morphz/rewind-backups/backup-large",
  );

  assert.equal(readFileSync(join(repoDir, "small.txt"), "utf8"), "v1\n");
  assert.equal(existsSync(join(repoDir, "temp-small.txt")), false);
  assert.equal(
    existsSync(largePath),
    true,
    "restoreSnapshot must not delete >5 MiB files skipped by captureShadowSnapshot",
  );
});

test("listDir and gitStatus keyset pagination never drop mixed-case entries", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "morphz-code-cursor-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  writeFileSync(join(repoDir, "init.txt"), "0\n", "utf8");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "initial");

  for (const name of ["a.ts", "B.ts", "c.ts", "D.ts"]) {
    writeFileSync(join(repoDir, name), `export const x = "${name}";\n`, "utf8");
  }

  const localFiles = new LocalFiles(
    join(root, "grants.json"),
    "11111111-1111-4111-8111-111111111111",
  );
  const grantRef = localFiles.authorizeProjectDirectory(
    repoDir,
    "proj-cursor",
    localAccess,
  );
  const grant = localFiles.resolveWorkspaceDirectoryGrant(
    grantRef.grantId,
    "proj-cursor",
    undefined,
    localAccess,
  );
  const service = new WorkspaceCodeService();

  const seenDir: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const page = await service.listDir(grant, { relativePath: "", limit: 1, cursor });
    seenDir.push(...page.entries.map((e) => e.name));
    if (!page.hasMore || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
  for (const name of ["a.ts", "B.ts", "c.ts", "D.ts"]) {
    assert.ok(seenDir.includes(name), `listDir pagination dropped ${name}: ${JSON.stringify(seenDir)}`);
  }

  const seenStatus: string[] = [];
  let statusCursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const page = await service.gitStatus(grant, { limit: 1, cursor: statusCursor });
    seenStatus.push(...page.entries.map((e) => e.path));
    if (!page.hasMore || !page.nextCursor) break;
    statusCursor = page.nextCursor;
  }
  for (const name of ["a.ts", "B.ts", "c.ts", "D.ts"]) {
    assert.ok(seenStatus.includes(name), `gitStatus pagination dropped ${name}: ${JSON.stringify(seenStatus)}`);
  }
});

test("canLightEditFileSlice rejects partial, offset, or truncated slices even when file.editable is true", async () => {
  const { canLightEditFileSlice } = await import(
    "../apps/web/src/features/code/CodeWorkspacePane.js"
  );
  assert.equal(
    canLightEditFileSlice({
      editable: true,
      hasMoreLines: true,
      truncated: false,
      startLine: 1,
    }),
    false,
  );
  assert.equal(
    canLightEditFileSlice({
      editable: true,
      hasMoreLines: false,
      truncated: true,
      startLine: 1,
    }),
    false,
  );
  assert.equal(
    canLightEditFileSlice({
      editable: true,
      hasMoreLines: false,
      truncated: false,
      startLine: 301,
    }),
    false,
  );
  assert.equal(
    canLightEditFileSlice({
      editable: true,
      hasMoreLines: false,
      truncated: false,
      startLine: 1,
    }),
    true,
  );
  assert.equal(canLightEditFileSlice(null), false);
});
