import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Application } from "../packages/application/src/application.js";
import type { RuntimeBridge } from "../packages/application/src/runtime.js";
import { localAccess } from "../packages/core/src/model.js";
import {
  composeBodyWithLibraryRefs,
  detectAtLibraryTrigger,
  extractLeadingLibraryRefs,
  stripAtLibraryTrigger,
} from "../apps/web/src/features/content/library-reference-format.js";
import { applySelectionRewrite } from "../apps/web/src/features/content/DocumentRewritePanel.js";
import { canSaveAttachmentToLibrary } from "../apps/web/src/AttachmentPreview.js";
import {
  isStagedDraftExecutionFile,
  stagedDraftDisplayTitle,
} from "../apps/web/src/features/content/staged-drafts.js";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";

const SAMPLE_ID_A = "content_" + "a".repeat(40);
const SAMPLE_ID_B = "content_" + "b".repeat(40);

test("M3.1: detectAtLibraryTrigger & stripAtLibraryTrigger 边界检查", () => {
  assert.deepEqual(detectAtLibraryTrigger("@报告", 3), {
    start: 0,
    end: 3,
    query: "报告",
  });
  assert.deepEqual(detectAtLibraryTrigger("请帮我看 @文档", 8), {
    start: 5,
    end: 8,
    query: "文档",
  });
  assert.deepEqual(detectAtLibraryTrigger("@", 1), {
    start: 0,
    end: 1,
    query: "",
  });
  // Email addresses or non-whitespace prefixes should not trigger @ lookup
  assert.equal(detectAtLibraryTrigger("user@example.com", 16), null);
  assert.equal(detectAtLibraryTrigger("请看 @文档 继续", 9), null);

  const stripped = stripAtLibraryTrigger("请参考 @季度 写个总结", {
    start: 4,
    end: 7,
  });
  assert.deepEqual(stripped, { text: "请参考  写个总结", caret: 4 });
});

test("M3.2: composeBodyWithLibraryRefs 与 extractLeadingLibraryRefs 去重及往返解析", () => {
  const composed = composeBodyWithLibraryRefs("帮我总结核心要点", [
    {
      id: SAMPLE_ID_A,
      title: "季度\n复盘[初稿]",
      kind: "document",
      projectId: "p1",
      versionRef: "2",
    },
    {
      id: SAMPLE_ID_A,
      title: "重复项应忽略",
      kind: "document",
      projectId: "p1",
      versionRef: "2",
    },
    {
      id: SAMPLE_ID_B,
      title: "调研表格",
      kind: "interactive",
      projectId: "p1",
      versionRef: "1",
    },
  ]);
  const extracted = extractLeadingLibraryRefs(composed);
  assert.deepEqual(extracted.refs, [
    { id: SAMPLE_ID_A, title: "季度 复盘 初稿" },
    { id: SAMPLE_ID_B, title: "调研表格" },
  ]);
  assert.equal(extracted.displayBody, "帮我总结核心要点");

  // Unprefixed messages pass through untouched
  assert.deepEqual(extractLeadingLibraryRefs("普通聊天消息\n第二行"), {
    refs: [],
    displayBody: "普通聊天消息\n第二行",
  });

  // Staged draft refs roundtrip, deduplicate, and mix with content refs cleanly
  const mixed = composeBodyWithLibraryRefs("结合草稿继续推进", [
    {
      id: "staged-draft:proj-draft-1",
      title: "迭代草案",
      kind: "staged-draft",
      projectId: "proj-draft-1",
      versionRef: null,
      stagedDraft: {
        draftId: "create-document:proj-draft-1",
        scopeProjectId: "proj-draft-1",
      },
    },
    {
      id: "staged-draft:proj-draft-1",
      title: "重复草稿忽略",
      kind: "staged-draft",
      projectId: "proj-draft-1",
      versionRef: null,
      stagedDraft: {
        draftId: "create-document:proj-draft-1",
        scopeProjectId: "proj-draft-1",
      },
    },
    {
      id: SAMPLE_ID_A,
      title: "参考资料一",
      kind: "document",
      projectId: "p1",
      versionRef: "1",
    },
  ]);
  const parsedMixed = extractLeadingLibraryRefs(mixed);
  assert.deepEqual(parsedMixed.refs, [
    {
      id: "staged-draft:proj-draft-1",
      title: "迭代草案",
      isDraft: true,
      draftProjectId: "proj-draft-1",
    },
    { id: SAMPLE_ID_A, title: "参考资料一" },
  ]);
  assert.equal(parsedMixed.displayBody, "结合草稿继续推进");

  assert.equal(
    isStagedDraftExecutionFile({
      kind: "machine",
      targetId: "node-1",
      name: "迭代草案.md",
      path: "/tmp/desktop/staged-drafts/0123456789abcdef0123456789abcdef.md",
    }),
    true,
  );
  assert.equal(
    isStagedDraftExecutionFile({
      kind: "machine",
      targetId: "node-1",
      name: "普通笔记.md",
      path: "/Users/me/notes/normal.md",
    }),
    false,
  );
  assert.equal(
    isStagedDraftExecutionFile({
      kind: "browser-workspace",
      targetId: "browser-edge-1",
      name: "草稿.md",
      path: "/workspace/drafts/proj_1.md",
    }),
    true,
  );
  assert.equal(stagedDraftDisplayTitle("测试.md"), "测试");
  assert.equal(stagedDraftDisplayTitle(".MD"), "新建文档草稿");
});

test("M3.3: applySelectionRewrite 精确替换与插入下方", () => {
  const src = "# 标题\n\n第一段旧文字。\n\n第二段保留。";
  assert.equal(
    applySelectionRewrite(src, "第一段旧文字。", "第一段润色文字。", "replace"),
    "# 标题\n\n第一段润色文字。\n\n第二段保留。",
  );
  assert.equal(
    applySelectionRewrite(src, "第一段旧文字。", "补充说明。", "insert-after"),
    "# 标题\n\n第一段旧文字。\n\n补充说明。\n\n第二段保留。",
  );
  assert.equal(
    applySelectionRewrite(src, "不存在的原文", "新段落", "replace"),
    null,
  );
});

test("M3.4: canSaveAttachmentToLibrary 与后端白名单对齐", () => {
  const sha = "c".repeat(64);
  assert.equal(
    canSaveAttachmentToLibrary({ assetId: sha, name: "notes.md", mime: "text/markdown" }),
    true,
  );
  assert.equal(
    canSaveAttachmentToLibrary({ assetId: sha, name: "book.pdf", mime: "application/pdf" }),
    true,
  );
  assert.equal(
    canSaveAttachmentToLibrary({ assetId: sha, name: "photo.webp", mime: "image/webp" }),
    true,
  );
  assert.equal(
    canSaveAttachmentToLibrary({ assetId: sha, name: "raw.bin", mime: "application/octet-stream" }),
    false,
  );
});

test("M3.5: ReaderService.marks 对未高亮 Markdown 文档返回空集且零写库", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const s = f.session();
    const doc = await s.createPlatformDocument({
      commandId: randomUUID(),
      objectId: randomUUID(),
      projectId: f.projectId,
      title: "纯普通文档",
      markdown: "# 标题\n\n从未使用过高亮或阅读器的文档正文。",
    });
    const page = await s.readPlatformReaderMarks({
      artifactId: doc.contentId,
      revision: 1,
      deleted: false,
      offset: 0,
      limit: 50,
    });
    assert.deepEqual(page.marks, []);
    assert.equal(page.hasMore, false);
    assert.equal(page.nextCursor, null);

    const readerDb = new DatabaseSync(join(f.directory, "reader.sqlite"), {
      readOnly: true,
    });
    try {
      const count = readerDb
        .prepare("SELECT COUNT(*) AS count FROM reading_sources")
        .get() as { count: number };
      assert.equal(count.count, 0);
    } finally {
      readerDb.close();
    }
  } finally {
    await f.close();
  }
});

test("M3.6: 主对话 (dialogue) 附件存入资料自动映射至个人无项目空间 (desk)", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const s = f.session();
    const spaces = await s.ensurePlatformSpaces();
    const mdBytes = Buffer.from("# 主对话附件\n存入无项目资料测试正文。");
    const assetId = createHash("sha256")
      .update(`text/markdown\0${createHash("sha256").update(mdBytes).digest("hex")}`)
      .digest("hex");
    const stubRuntime = {
      async platformAcceptedAttachment(
        scope: { projectId: string; conversationId: string },
        _access: unknown,
        inputId: string,
        reqAssetId: string,
      ) {
        if (
          scope.projectId === spaces.dialogueId &&
          inputId === "input-dialogue-1" &&
          reqAssetId === assetId
        ) {
          return {
            mime: "text/markdown",
            bytes: mdBytes,
            name: "对话笔记.md",
            sha256: createHash("sha256").update(mdBytes).digest("hex"),
          };
        }
        return null;
      },
    } as unknown as RuntimeBridge;

    const importApp = new Application(f.store, {
      runtime: stubRuntime,
      platformWork: f.domains.work,
      platformDocuments: f.domains.content,
      platformReader: f.domains.reader,
      images: f.domains.images,
    });
    const saved = await importApp
      .session(localAccess)
      .importPlatformContentAttachment({
        commandId: randomUUID(),
        projectId: spaces.dialogueId,
        conversationId: `conv-${spaces.dialogueId}`,
        inputId: "input-dialogue-1",
        assetId,
      });
    assert.equal(saved.kind, "document");
    assert.equal(saved.projectId, spaces.deskId);
    assert.equal(saved.title, "对话笔记");
  } finally {
    await f.close();
  }
});
