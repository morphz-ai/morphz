import { cognitiveReadIdSchema } from "../packages/core/src/cognitive-app-tool.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  cognitiveAppToolSchema,
  parseCognitiveAppToolRequest,
  projectCognitiveCatalogForAgent,
  projectCognitiveDescriptionForAgent,
} from "../packages/core/src/cognitive-app-tool.js";
import {
  parseCognitiveAppCatalog,
  type CognitiveAppDescriptionDto,
} from "../packages/core/src/cognitive-app-api.js";
import { workToolDefinitions } from "../packages/application/src/agent-tools.js";

const target = {
  appId: "example.notes",
  version: "1.0.0",
  connectionId: "connection",
};
const write = () => ({
  action: "invoke",
  ...target,
  mode: "command",
  operationId: "notes.create",
  parameters: { title: "Exact", markdown: "Normal\u0000 business JSON" },
  resources: [],
});

test("canonical and compatibility Host manifests stay within unchanged Runtime UTF-8 limits with headroom", () => {
  for (const tool of workToolDefinitions) {
    assert.ok(
      Buffer.byteLength(tool.description, "utf8") <= 15800,
      `${tool.name} must retain description headroom below Rust's 16000-byte cap`,
    );
    assert.ok(
      Buffer.byteLength(JSON.stringify(tool.parameters), "utf8") <= 262144,
    );
    assert.doesNotMatch(tool.description, /notes\.create|PRIVATE-ORIGINAL/);
  }
});

test("five finite cognitive tool schemas contain no identity, management or mutable endpoint", () => {
  assert.deepEqual(
    cognitiveAppToolSchema.options.map((schema) => schema.shape.action.value),
    ["list", "describe", "invoke", "status", "recover"],
  );
  const json = z.toJSONSchema(cognitiveAppToolSchema, { io: "input" });
  assert.doesNotMatch(
    JSON.stringify(json),
    /projectId|principalId|credential|endpoint|baseUrl|hostBinding|tenantId|sourceInputId/,
  );
  for (const action of ["install", "grant", "connect", "connection-state"])
    assert.throws(() => parseCognitiveAppToolRequest({ action }));
  for (const extra of [
    { commandId: "model-write-id" },
    { projectId: "project" },
    { source: "input" },
    { credential: "secret" },
    { actor: {} },
    { url: "http://example.com" },
  ])
    assert.throws(() => parseCognitiveAppToolRequest({ ...write(), ...extra }));
  assert.equal(parseCognitiveAppToolRequest({ action: "list" }).action, "list");
  assert.throws(() =>
    parseCognitiveAppToolRequest({ action: "list", limit: 51 }),
  );
});

test("own-data guard is before schema access, rejects getters/toJSON without executing them", () => {
  let count = 0;
  const getter = () => {
    count++;
    throw new Error("caller-secret");
  };
  const nested = Object.defineProperty({}, "title", {
    enumerable: true,
    get: getter,
  });
  const root = Object.defineProperty({}, "action", {
    enumerable: true,
    get: getter,
  });
  const serialization = { ...write(), toJSON: getter };
  for (const candidate of [
    root,
    { ...write(), parameters: nested },
    serialization,
  ])
    assert.throws(() => parseCognitiveAppToolRequest(candidate));
  assert.equal(count, 0);
  assert.throws(() => parseCognitiveAppToolRequest(Object.create(write())));
});

test("parsed requests are independent snapshots and preserve exact opaque refs/business JSON", () => {
  const input = {
    ...write(),
    parameters: { title: "emoji 😀\n", markdown: "Raw\u0000business JSON" },
    resources: [{ objectId: "folder/原件:😀", versionRef: "v:opaque/zero-00" }],
  };
  const parsed = parseCognitiveAppToolRequest(input);
  input.parameters.title = "changed";
  input.resources[0]!.versionRef = "other";
  assert.equal(parsed.action, "invoke");
  if (parsed.action === "invoke") {
    assert.deepEqual(parsed.parameters, {
      title: "emoji 😀\n",
      markdown: "Raw\u0000business JSON",
    });
    assert.deepEqual(parsed.resources, [
      { objectId: "folder/原件:😀", versionRef: "v:opaque/zero-00" },
    ]);
  }
  for (const action of ["status", "recover"])
    assert.equal(
      parseCognitiveAppToolRequest({
        action,
        ...target,
        commandId: "original-command",
      }).action,
      action,
    );
  const valid = {
    ...target,
    object: { objectId: "opaque/id", versionRef: "原件/😀\nv1" },
  };
  assert.deepEqual(cognitiveReadIdSchema.parse(valid), valid);
  assert.throws(() =>
    parseCognitiveAppToolRequest({
      ...valid,
      action: "read-object",
      maxBytes: 32,
    }),
  );
  for (const versionRef of [1, "unsafe\u0000version", "unpaired\ud800"])
    assert.throws(() =>
      cognitiveReadIdSchema.parse({
        ...target,
        object: { objectId: "opaque/id", versionRef },
      }),
    );
});

test("wire, business value and resources retain existing fixed UTF-8/depth/size budgets", () => {
  assert.throws(() =>
    parseCognitiveAppToolRequest({
      ...write(),
      parameters: "汉".repeat(100000),
    }),
  );
  assert.throws(() =>
    parseCognitiveAppToolRequest({
      ...write(),
      resources: Array.from({ length: 33 }, (_, index) => ({
        objectId: `id-${index}`,
        versionRef: "ref",
      })),
    }),
  );
  assert.throws(() =>
    parseCognitiveAppToolRequest({
      ...write(),
      resources: [
        { objectId: "same", versionRef: "v1" },
        { objectId: "same", versionRef: "v2" },
      ],
    }),
  );
  assert.throws(() =>
    parseCognitiveAppToolRequest({ ...write(), parameters: Number.NaN }),
  );
  const cycle: { value?: unknown } = {};
  cycle.value = cycle;
  assert.throws(() =>
    parseCognitiveAppToolRequest({ ...write(), parameters: cycle }),
  );
  let deep: unknown = null;
  for (let count = 0; count < 35; count++) deep = { value: deep };
  assert.throws(() =>
    parseCognitiveAppToolRequest({ ...write(), parameters: deep }),
  );
});

test("cognitive.describe accepts optional operationId and enforces portable bounds", () => {
  const parsed = parseCognitiveAppToolRequest({
    action: "describe",
    appId: "io.morphz.reader",
    version: "1.0.6",
    operationId: "books.navigate",
  });
  assert.equal(parsed.action, "describe");
  if (parsed.action === "describe") {
    assert.equal(parsed.operationId, "books.navigate");
  }
  for (const operationId of ["", "a".repeat(201), "bad\u0000id"]) {
    assert.throws(() =>
      parseCognitiveAppToolRequest({
        action: "describe",
        appId: "io.morphz.reader",
        version: "1.0.6",
        operationId,
      }),
    );
  }
});

test("projectCognitiveCatalogForAgent strips base64 iconImage without breaking catalog DTO", () => {
  const rawIcon = "data:image/png;base64," + "A".repeat(85_000);
  const catalog = parseCognitiveAppCatalog({
    versions: [
      {
        appId: "io.morphz.reader",
        version: "1.0.6",
        definitionHash: "a".repeat(64),
        title: "阅读",
        description: "沉浸阅读器",
        icon: "book",
        iconImage: rawIcon,
        registeredAt: "2026-12-26T00:00:00.000Z",
        installationState: "active",
        harness: null,
        ui: null,
        grant: null,
      },
    ],
    connections: [],
    nextVersionsAfter: null,
    nextConnectionsAfter: null,
  });
  assert.equal(catalog.versions[0]!.iconImage, rawIcon);
  const projected = projectCognitiveCatalogForAgent(catalog);
  assert.equal(parseCognitiveAppCatalog(projected).versions.length, 1);
  assert.equal("iconImage" in projected.versions[0]!, false);
  assert.equal(catalog.versions[0]!.iconImage, rawIcon);
  assert.ok(Buffer.byteLength(JSON.stringify(projected), "utf8") < 1000);
});

test("projectCognitiveDescriptionForAgent applies two-stage progressive disclosure on real reader manifest", () => {
  const manifest = JSON.parse(
    readFileSync(
      new URL("../apps/reader-sdk-app/manifest.json", import.meta.url),
      "utf8",
    ),
  );
  const rawBytes = Buffer.byteLength(JSON.stringify(manifest), "utf8");
  assert.ok(rawBytes > 100_000);
  const description = {
    definition: manifest,
    definitionHash: "b".repeat(64),
    grantRevision: 1,
  } as unknown as CognitiveAppDescriptionDto;

  const summary = projectCognitiveDescriptionForAgent(description);
  assert.ok(summary && summary.disclosure === "summary");
  assert.equal("iconImage" in summary.definition, false);
  assert.ok(Buffer.byteLength(JSON.stringify(summary), "utf8") < 6_000);
  const summaryIds = summary.definition.operations.map((op) => op.id);
  assert.ok(summaryIds.includes("books.navigate"));
  assert.ok(!summaryIds.includes("books.on-archive"));
  assert.ok(!summaryIds.includes("books.on-unarchive"));
  assert.ok(!summaryIds.includes("books.on-delete"));
  for (const op of summary.definition.operations) {
    assert.equal("inputSchema" in op, false);
    assert.equal("outputSchema" in op, false);
  }

  const nav = projectCognitiveDescriptionForAgent(
    description,
    "books.navigate",
  );
  assert.ok(nav && nav.disclosure === "operation");
  assert.equal(nav.operation.id, "books.navigate");
  assert.ok(nav.operation.inputSchema);
  assert.equal("outputSchema" in nav.operation, false);
  assert.equal("iconImage" in nav, false);
  assert.ok(Buffer.byteLength(JSON.stringify(nav), "utf8") < 1_500);

  const hook = projectCognitiveDescriptionForAgent(
    description,
    "books.on-archive",
  );
  assert.ok(hook && hook.disclosure === "operation");
  assert.equal(hook.operation.id, "books.on-archive");

  assert.equal(
    projectCognitiveDescriptionForAgent(description, "books.does-not-exist"),
    null,
  );
});
