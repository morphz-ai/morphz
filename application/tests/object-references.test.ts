import test from "node:test";
import assert from "node:assert/strict";
import {
  attachReferences,
  groupReferences,
} from "../apps/web/src/reference-timeline.js";
import {
  sourceRequestSchema,
  objectReferenceSchema,
  type ReferencePage,
} from "../packages/core/src/object-reference.js";
import { artifactOutputSchema } from "../packages/core/src/conversation.js";

const at = "2026-12-18T11:00:00.000Z";
const project = {
  kind: "project" as const,
  id: "project",
  title: "同名",
  archived: false,
  revision: 1,
  commandId: "create",
  committedAt: at,
  inputId: "a",
};

test("创建回执按原输入和对象身份去重，在交错回复后精确落位，不依据同名或工具步骤", () => {
  const pages: Record<string, ReferencePage> = {
    a: {
      items: [
        project,
        project,
        { ...project, id: "other", commandId: "other" },
        { ...project, inputId: "wrong" },
      ],
      next: null,
    },
    b: {
      items: [{ ...project, inputId: "b", id: "second", commandId: "b1" }],
      next: null,
    },
  };
  const groups = groupReferences(
    new Set(["a", "b"]),
    pages,
    [],
    [],
    () => undefined,
    () => undefined,
  );
  assert.equal(groups.get("a")?.items.length, 2);
  assert.equal(groups.get("b")?.items.length, 1);
  const msg = (id: string, inputId?: string, kind = "reply") => ({
    id,
    createdAt: at,
    input: inputId ? null : { id },
    reply: inputId ? { inputId, kind } : null,
  });
  const timeline = attachReferences(
    [
      msg("a"),
      msg("step", "a", "tool"),
      msg("b"),
      msg("rb", "b"),
      msg("ra", "a"),
      msg("step2", "a", "tool"),
      msg("no-receipt"),
    ],
    groups,
  );
  assert.deepEqual(
    timeline.map((row) => row.id),
    [
      "a",
      "step",
      "b",
      "rb",
      "results:b",
      "ra",
      "results:a",
      "step2",
      "no-receipt",
    ],
  );
});

test("同轮多次保存只交付最后提交的版本，后续编辑不改写当时版本", () => {
  const data = [2, 1, 2].map((revision, i) =>
    artifactOutputSchema.parse({
      inputId: "a",
      projectId: "p",
      artifactId: "doc",
      commandId: "doc" + i,
      createdAt: at,
      revision,
      availability: "available",
    }),
  );
  const groups = groupReferences(
    new Set(["a"]),
    undefined,
    data,
    [],
    (_id, v) => "当时 v" + v,
    () => 4,
  );
  const rows = groups.get("a")!.items;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, "content");
  if (rows[0]?.kind === "content") {
    assert.equal(rows[0].revision, 2);
    assert.equal(rows[0].latestRevision, 4);
    assert.equal(rows[0].title, "当时 v2");
  }
  assert.equal(
    groupReferences(
      new Set(),
      undefined,
      data,
      [],
      () => null,
      () => 4,
    ).size,
    0,
  );
});

test("失权占位不携带标题、对象标识、负责人或任意跳转地址", () => {
  assert.deepEqual(
    objectReferenceSchema.parse({
      ...project,
      kind: "unavailable",
      assigneeId: "person",
      url: "https://example.org",
    }),
    { kind: "unavailable", commandId: "create", inputId: "a", committedAt: at },
  );
  assert.equal(
    sourceRequestSchema.safeParse({
      kind: "project",
      id: "p",
      url: "https://example.org",
    }).success,
    false,
  );
  assert.equal(
    sourceRequestSchema.safeParse({ kind: "project", id: "../p" }).success,
    false,
  );
});
