import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalFiles } from "../packages/application/src/local-files.js";
import { PlatformAgentTools } from "../packages/application/src/platform-agent-tools.js";
import type { PlatformAgentDomain } from "../packages/application/src/platform-agent-tools.js";
import type {
  HostInvocation,
  ToolScope,
} from "../packages/application/src/agent-tools.js";

test("Platform Agent reads only the actual input's local grants and revocation fences later calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-platform-local-agent-"));
  try {
    const work = join(root, "original");
    mkdirSync(work);
    writeFileSync(join(work, "note.txt"), "原位文本 v1");
    const files = new LocalFiles(join(root, "grants.json"), randomUUID());
    const human = { principalId: "human", actantId: "human-actant" };
    const directory = files.authorizeDirectory(
      work,
      "project-one",
      "conversation-one",
      human,
    );
    const localFile = files.select(
      join(work, "note.txt"),
      "project-one",
      human,
    );
    let source: Record<string, unknown> = {
      input_id: "input-one",
      workspace_id: "project-one",
      author_actant_id: human.actantId,
      conversation_id: "conversation-one",
      localFile: localFile.reference,
      directories: [directory],
    };
    const readonly = files.select(work, "project-one", human);
    const tools = new PlatformAgentTools({
      authority: {
        withInvocation: async (
          _route: unknown,
          action: (
            actor: unknown,
            scope: unknown,
            identity: unknown,
          ) => Promise<unknown>,
        ) =>
          action(
            { credential: "verified-agent" },
            { kind: "input", projectId: "project-one", inputId: "input-one" },
            {
              principalId: human.principalId,
              humanActantId: human.actantId,
            },
          ),
      },
      inputForInvocation: async () => source,
      localFiles: files,
      content: {
        platform: {
          getProject: async () => ({
            deleted_at: null,
            archived_at: null,
          }),
        },
      },
    } as unknown as PlatformAgentDomain);
    const route = {
      context_id: "context-one",
      job_id: "job-one",
      tool_call_id: "call-one",
    } as HostInvocation;
    const scope = {
      platform: true,
      platformSource: "input",
      projectId: "project-one",
      inputId: "input-one",
    } as ToolScope;

    const open = (id: string, entry?: string) =>
      tools.readResource(route, scope, {
        protocol: 1,
        ref: { source: "host:morphz-files", id },
        view: "auto",
        select: { entry },
        cursor: null,
      });
    assert.equal(
      (await open(localFile.reference.grantId)).value.text,
      "原位文本 v1",
    );
    writeFileSync(join(work, "emoji.txt"), "🦀下一页");
    await assert.rejects(open(directory.grantId, "note.txt"), /范围/);
    source = { ...source, localFile: readonly.reference };
    const request = {
      protocol: 1,
      ref: { source: "host:morphz-files", id: readonly.reference.grantId },
      view: "text",
      select: { entry: "emoji.txt", limit: 1 },
      cursor: null,
    } as const;
    const first = await tools.readResource(route, scope, request);
    assert.equal(first.value.text, "🦀");
    assert.ok(first.next_cursor);
    const next = { ...request, ref: first.ref, cursor: first.next_cursor };
    assert.equal(
      (await tools.readResource(route, scope, next)).value.text,
      "下",
    );
    const listing = {
      ...request,
      view: "entries" as const,
      select: { limit: 1 },
    };
    const names = await tools.readResource(route, scope, listing);
    assert.ok(names.next_cursor);
    writeFileSync(join(work, "added.txt"), "another file");
    await assert.rejects(
      tools.readResource(route, scope, {
        ...listing,
        ref: names.ref,
        cursor: names.next_cursor,
      }),
      /版本已变化/,
    );
    writeFileSync(join(work, "emoji.txt"), "不同版本");
    await assert.rejects(tools.readResource(route, scope, next), /版本已变化/);
    source = { ...source, localFile: localFile.reference };
    writeFileSync(join(work, "note.txt"), "原位文本 v2");
    await assert.rejects(open(localFile.reference.grantId), /已变化/);
    files.revoke(localFile.reference.grantId, "project-one", human);
    await assert.rejects(open(localFile.reference.grantId), /未获授权/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
