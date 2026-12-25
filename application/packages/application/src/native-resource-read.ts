import { createHash } from "node:crypto";
import { z } from "zod";
import { cognitiveReadIdSchema } from "../../core/src/cognitive-app-tool.js";
import { domainWireLimits } from "../../cognitive-app-sdk/src/domain-wire.js";
import { DomainError, id } from "../../core/src/model.js";
import {
  localFileReferenceSchema,
} from "../../core/src/local-files.js";
import type { PlatformActor } from "../../platform/src/store.js";
import type { HostInvocation, ToolScope } from "./agent-tools.js";
import type { PlatformAgentDomain } from "./platform-agent-tools.js";
import type { RuntimePlatformIdentity } from "./runtime-platform-authority.js";
import { readTextEnd } from "./read-text-end.js";
import { tablePage } from "./native-row-page.js";

export const nativeReadSources = [
  {
    namespace: "host:morphz-apps",
    protocol: 1,
    views: ["text", "json", "entries"],
  },
  {
    namespace: "host:morphz-objects",
    protocol: 1,
    views: ["text", "rows", "entries"],
  },
  { namespace: "host:morphz-files", protocol: 1, views: ["text", "entries"] },
] as const;

const coordinate = z.number().int().positive().max(100_000);
const column = z.number().int().min(1).max(24);
export const nativeReadSchema = z
  .object({
    protocol: z.literal(1),
    ref: z.union([
      z
        .object({
          source: z.literal("host:morphz-apps"),
          id: z.string().min(1).max(4096),
          revision: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict(),
      z
        .object({
          source: z.enum(["host:morphz-objects", "host:morphz-files"]),
          id,
          revision: z.string().min(1).max(256).optional(),
        })
        .strict(),
    ]),
    view: z.enum(["auto", "text", "rows", "entries", "json"]),
    select: z
      .object({
        entry: z.string().min(1).max(4096).optional(),
        page: coordinate.optional(),
        offset: z.number().int().min(0).max(2_000_000_000).optional(),
        limit: z.number().int().min(1).max(12_000).optional(),
        columns: z.tuple([column, column]).optional(),
        query: z.string().max(500).optional(),
        sort: z
          .object({
            column_id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
            descending: z.boolean(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    cursor: z.string().max(128).nullable(),
  })
  .strict();
export type NativeRead = z.infer<typeof nativeReadSchema>;
export type ReadPosition = { offset: number; part: number; inner: number };
type View = Exclude<NativeRead["view"], "auto">;
type Fragment = {
  view: View;
  revision: string;
  value: Record<string, unknown>;
  next?: Partial<ReadPosition>;
};

function invalid(message: string): never {
  throw new DomainError("invalid", message);
}

function denied(): never {
  throw new DomainError("forbidden", "当前范围内没有可读的此类资源。");
}

// The Runtime returns the original selectors with next. Bind that continuation
// to the verified caller, resource, version, actual view and selection. This
// checksum detects mixed-up pages; it never substitutes for live authorization.
function cursorFor(
  route: HostInvocation,
  request: NativeRead,
  view: View,
  revision: string,
  position: Partial<ReadPosition>,
) {
  const prefix = [
    position.offset ?? 0,
    position.part ?? 0,
    position.inner ?? 0,
  ].join(".");
  const checksum = createHash("sha256")
    .update(
      JSON.stringify([
        route.principal_id,
        route.agent_id,
        route.context_id,
        route.session_id,
        request.ref.source,
        request.ref.id,
        revision,
        view,
        request.select,
        prefix,
      ]),
    )
    .digest("base64url");
  return prefix + "." + checksum;
}

function positionOf(route: HostInvocation, request: NativeRead): ReadPosition {
  const { cursor, select, ref, view } = request;
  if (cursor === null) return { offset: select.offset ?? 0, part: 0, inner: 0 };
  const [offset, part, inner] = cursor.split(".").map(Number);
  const position = { offset: offset!, part: part!, inner: inner! };
  if (
    !ref.revision ||
    view === "auto" ||
    !Object.values(position).every(
      (n) => Number.isSafeInteger(n) && n >= 0 && n <= 2_000_000_000,
    ) ||
    cursorFor(route, request, view, ref.revision, position) !== cursor
  )
    invalid("续读位置与来源、版本或选择范围不匹配，请使用完整的 next。");
  return position;
}

function requireView(request: NativeRead, view: View) {
  if (request.view !== "auto" && request.view !== view)
    invalid("该资源不支持所选读取方式。");
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const maxBytes = 24 * 1024;
function textPage(
  revision: string,
  value: Record<string, unknown>,
  text: string,
  offset: number,
  limit: number,
  more?: Partial<ReadPosition>,
): Fragment {
  const end = readTextEnd(text, offset, limit);
  return {
    view: "text",
    revision,
    value: {
      ...value,
      offset,
      end,
      totalCharacters: text.length,
      text: text.slice(offset, end),
    },
    next: end < text.length ? { offset: end } : more,
  };
}

function entriesPage(
  revision: string,
  value: Record<string, unknown>,
  rows: unknown[],
  offset: number,
  more: boolean,
): Fragment {
  const entries = [];
  let bytes = size(value) + 128;
  for (const row of rows) {
    bytes += size(row) + 1;
    if (bytes > maxBytes) break;
    entries.push(row);
  }
  if (!entries.length && (rows.length || more))
    invalid("单条目录记录超过读取预算。");
  return {
    view: "entries",
    revision,
    value: { ...value, entries, offset },
    next:
      more || entries.length < rows.length
        ? { offset: offset + entries.length }
        : undefined,
  };
}

async function bookPage(
  domain: PlatformAgentDomain,
  actor: PlatformActor,
  request: NativeRead,
  revision: number,
  position: ReadPosition,
): Promise<Fragment> {
  const { ref, view, select } = request;
  const reader = domain.reader;
  if (!reader) denied();
  if (select.page !== undefined && select.entry !== undefined)
    invalid("请只指定章节 ID 或章节序号。");
  const { offset } = position;
  if (
    view === "entries" ||
    (view === "auto" && !select.entry && !select.page)
  ) {
    if (select.entry || select.page) invalid("目录不接受章节选择。");
    const page = await reader.contentsPage(
      actor,
      ref.id,
      revision,
      Math.min(select.limit ?? 30, 99),
      offset ? offset - 1 : undefined,
    );
    return entriesPage(
      String(revision),
      { kind: "contents" },
      page.sections,
      offset,
      page.hasMore,
    );
  }
  requireView(request, "text");
  const sectionId =
    select.entry ??
    (
      await reader.contentsPage(
        actor,
        ref.id,
        revision,
        1,
        (select.page ?? 1) > 1 ? select.page! - 2 : undefined,
      )
    ).sections[0]?.id;
  if (!sectionId) invalid("章节不存在。");
  let limit = Math.min(select.limit ?? 3000, 3500);
  // Keep OCR lines and character coordinates together. Dense OCR can be
  // larger than its text, so shorten the slice, never drop its annotations.
  for (;;) {
    const section = await reader.readSlice(
      actor,
      ref.id,
      revision,
      sectionId,
      offset,
      limit + 1,
    );
    const length = readTextEnd(section.text, 0, limit);
    const end = offset + length;
    const value = {
      kind: "section",
      chapter: section.title,
      totalCharacters: section.totalCharacters,
      location: {
        sourceId: section.sourceLocatorId,
        sectionId,
        start: offset,
        end,
      },
      text: section.text.slice(0, length),
      offset,
      end,
      ...(section.ocr
        ? {
            ocr: {
              ...section.ocr,
              lines: section.ocr.lines
                .filter((line) => line.start < end)
                .map((line) =>
                  line.end <= end
                    ? line
                    : {
                        ...line,
                        text: line.text.slice(0, end - line.start),
                        end,
                        partial: true,
                      },
                ),
            },
          }
        : {}),
    };
    if (size(value) <= maxBytes && !section.ocr?.linesTruncated) {
      if (!length && end < section.totalCharacters)
        invalid("章节读取没有前进。");
      return {
        view: "text",
        revision: String(revision),
        value,
        next: end < section.totalCharacters ? { offset: end } : undefined,
      };
    }
    if (limit <= 1) invalid("单条阅读记录超过读取预算。");
    limit = Math.floor(limit / 2);
  }
}

// Only the existing app gateway may resolve this reference. Its immutable
// identity and the returned content must match on every continuation.
async function applicationPage(
  domain: PlatformAgentDomain,
  actor: PlatformActor,
  scope: ToolScope,
  request: NativeRead,
  position: ReadPosition,
): Promise<Fragment> {
  const service = domain.cognitiveApps;
  if (!service || scope.delegatedReaderContextId) denied();
  const { select, ref, view } = request;
  if (
    (view !== "auto" &&
      view !== "json" &&
      view !== "text" &&
      view !== "entries") ||
    Object.keys(select).some(
      (key) => key !== "limit" && key !== "offset" && key !== "entry" && key !== "page",
    ) ||
    (view === "json" && Object.keys(select).length)
  )
    invalid("应用原件支持 json、entries 或按条目与文字范围读取。");
  let parsed: unknown;
  try {
    parsed = JSON.parse(ref.id);
  } catch {
    invalid("请提供包含应用、连接和确切版本的原件引用。");
  }
  const locator = cognitiveReadIdSchema.parse(parsed);
  const entry =
    select.entry ?? (select.page !== undefined ? String(select.page) : undefined);
  const structuredRequest =
    view === "entries" || entry !== undefined || view === "text";
  const result = await service.readObject(actor, {
    ...locator,
    projectId: scope.projectId,
    maxBytes: structuredRequest
      ? Math.min(domainWireLimits.objectReadBytes, maxBytes * 4)
      : domainWireLimits.objectReadBytes,
    ...(view !== "auto" ? { view } : {}),
    ...(entry !== undefined ? { entry } : {}),
    ...(select.offset !== undefined || position.offset > 0
      ? { offset: position.offset }
      : {}),
    ...(select.limit !== undefined ? { limit: select.limit } : {}),
  });
  const versionRevision = createHash("sha256")
    .update(
      JSON.stringify([
        result.authority,
        result.object,
        result.kind,
        result.title,
      ]),
    )
    .digest("hex");

  if (result.content.format === "entries") {
    if (view !== "auto" && view !== "entries")
      invalid("该应用原件返回目录视图，请使用 view=entries。");
    const offset = result.content.offset ?? position.offset;
    const more = Boolean(result.content.hasMore);
    return entriesPage(
      versionRevision,
      {
        kind: result.kind,
        title: result.title,
        object: result.object,
        ...(result.content.totalEntries !== undefined
          ? { totalEntries: result.content.totalEntries }
          : {}),
      },
      [...result.content.entries],
      offset,
      more,
    );
  }

  if (
    (result.content.format === "text" ||
      result.content.format === "markdown") &&
    (result.content.offset !== undefined ||
      result.content.totalCharacters !== undefined ||
      result.content.hasMore !== undefined)
  ) {
    if (view === "entries") invalid("该应用原件不支持目录视图。");
    const offset = result.content.offset ?? position.offset;
    const text = result.content.text;
    const end = result.content.end ?? offset + text.length;
    const hasMore = Boolean(result.content.hasMore);
    const rev = ref.revision ?? versionRevision;
    return {
      view: "text",
      revision: rev,
      value: {
        kind: result.kind,
        title: result.title,
        format: result.content.format,
        object: result.object,
        ...(entry !== undefined ? { entry } : {}),
        ...(result.content.location !== undefined
          ? { location: result.content.location }
          : {}),
        ...(result.content.metadata !== undefined
          ? { metadata: result.content.metadata }
          : {}),
        offset,
        end,
        ...(result.content.totalCharacters !== undefined
          ? { totalCharacters: result.content.totalCharacters }
          : {}),
        text,
      },
      next: hasMore ? { offset: end } : undefined,
    };
  }

  if (view === "entries") invalid("该应用原件不支持目录视图。");
  const encoded = JSON.stringify(result);
  const revision = createHash("sha256").update(encoded).digest("hex");
  if (
    view !== "text" &&
    !Object.keys(select).length &&
    Buffer.byteLength(encoded) <= maxBytes
  )
    return { view: "json", revision, value: { ...result } };
  if (view === "json") invalid("原件超过一页，请用 text 并按 next 续读。");
  return textPage(
    revision,
    { format: "json" },
    encoded,
    position.offset,
    Math.min(select.limit ?? 3000, 3500),
  );
}

async function objectPage(
  domain: PlatformAgentDomain,
  actor: PlatformActor,
  scope: ToolScope,
  request: NativeRead,
  position: ReadPosition,
): Promise<Fragment> {
  const { content } = domain;
  const { ref, select, view } = request;
  const entry = await content.platform.content(actor, ref.id);
  if (entry.availability !== "available") denied();
  const revision = Number(ref.revision ?? entry.observed_version_ref);
  if (
    !Number.isSafeInteger(revision) ||
    revision <= 0 ||
    (ref.revision && String(revision) !== ref.revision)
  )
    invalid("需要确切的原件版本。");
  const isObject =
    entry.app_id === "morphz.objects" &&
    entry.instance_id === content.instanceIds.objects;
  const book = entry.app_id === "morphz.reader" && entry.kind === "publication";
  const document = isObject && entry.kind === "document";
  const delegated = scope.delegatedReaderContextId !== undefined;
  if (delegated && !book && !document) denied();
  const table = isObject && entry.kind === "interactive";
  const checkPublication = async () => {
    const [authorized] = await content.platform.agentReaderEntries(
      actor,
      content.instanceIds,
      { publication: ref.id, projectId: entry.project_id },
    );
    if (!authorized) denied();
  };
  if (entry.project_id !== scope.projectId) {
    if (delegated || scope.platformSource !== "input") denied();
    if (book) await checkPublication();
    else if (document || table)
      await content.platform.agentContentProject(actor, entry.project_id, "reference");
    else denied();
  }
  if (!table && (select.columns || select.query !== undefined || select.sort))
    invalid("仅表格支持列、筛选和排序。");
  let result: Fragment;
  if (
    book ||
    (document &&
      (delegated || view === "entries" || select.entry || select.page))
  ) {
    result = await bookPage(domain, actor, request, revision, position);
  } else if (table) {
    if (select.page || select.entry) invalid("表格请按行或列读取。");
    if (view !== "rows" && view !== "auto" && view !== "text")
      invalid("表格支持 rows 和 text。");
    if ((select.limit ?? 0) > 100)
      invalid("每次最多读取 100 行，请按 next 续读。");
    const page = await content.objects.queryInteractiveRows({
      credential: actor.credential,
      objectId: entry.app_object_id,
      revision,
      offset: position.offset,
      limit: select.limit ?? 50,
      query: select.query,
      sort: select.sort && {
        columnId: select.sort.column_id,
        descending: select.sort.descending,
      },
    });
    if (page.contentId !== ref.id || page.revision !== revision) denied();
    result = tablePage(page, request, position);
  } else {
    if (!isObject || !["document", "image", "pdf"].includes(entry.kind))
      denied();
    requireView(request, "text");
    if (select.entry || (select.page && entry.kind !== "pdf"))
      invalid("此原件不支持所选章节或页码。");
    const object = await content.objects.readObject({
      credential: actor.credential,
      objectId: entry.app_object_id,
      revision,
    });
    const original = object.content;
    if (
      object.contentId !== ref.id ||
      object.projectId !== entry.project_id ||
      original.kind !== entry.kind ||
      object.revision !== revision
    )
      denied();
    const meta = {
      title: object.title,
      headRevision: object.headRevision,
      objectId: object.objectId,
      contentId: ref.id,
    };
    const limit = Math.min(select.limit ?? 3000, 3500);
    if (original.kind === "pdf") {
      const page = select.page ?? position.part + 1;
      const text = original.pages[page - 1];
      if (text === undefined) invalid("PDF 页码不存在。");
      if (
        !text.trim() &&
        (select.page || !original.pages.some((part) => part.trim()))
      )
        invalid("此页没有提取到文字。");
      result = textPage(
        String(revision),
        { ...meta, kind: "pdf", page, pageCount: original.pages.length },
        text,
        position.offset,
        limit,
        !select.page && page < original.pages.length
          ? { part: page }
          : undefined,
      );
      if (result.next?.offset && !select.page) result.next.part = page - 1;
    } else {
      if (original.kind !== "image" && original.kind !== "document") denied();
      result = textPage(
        String(revision),
        { ...meta, kind: original.kind === "image" ? "image_alt" : "document" },
        original.kind === "image" ? original.alt : original.markdown,
        position.offset,
        limit,
      );
    }
  }
  const current = await content.platform.content(actor, ref.id);
  if (
    current.project_id !== entry.project_id ||
    current.availability !== "available" ||
    current.instance_id !== entry.instance_id ||
    current.app_object_id !== entry.app_object_id ||
    current.kind !== entry.kind
  )
    denied();
  if (book && entry.project_id !== scope.projectId) await checkPublication();
  return result;
}

// Only read-only viewer references belong to the Host.
async function inputFileGrants(
  domain: PlatformAgentDomain,
  route: HostInvocation,
  projectId: string,
  identity: RuntimePlatformIdentity,
  inputId: string | null,
) {
  const { localFiles: files, inputForInvocation } = domain;
  if (!inputId || !files || !inputForInvocation) denied();
  const input = z
    .object({
      input_id: z.literal(inputId),
      workspace_id: z.literal(projectId),
      author_actant_id: z.literal(identity.humanActantId),
      conversation_id: z.string().min(1),
      localFile: localFileReferenceSchema.optional(),
    })
    .parse(await inputForInvocation(route));
  const author = {
    principalId: identity.principalId,
    actantId: identity.humanActantId,
  };
  return { files, input, author };
}

async function filePage(
  domain: PlatformAgentDomain,
  actor: PlatformActor,
  route: HostInvocation,
  scope: ToolScope,
  identity: RuntimePlatformIdentity,
  request: NativeRead,
  position: ReadPosition,
): Promise<Fragment> {
  const { ref, select } = request;
  if (scope.delegatedReaderContextId || scope.platformSource !== "input")
    denied();
  if (
    select.page ||
    select.columns ||
    select.query !== undefined ||
    select.sort ||
    request.view === "rows"
  )
    invalid("本机授权引用只支持文本和目录条目。");
  const { files, author, input } = await inputFileGrants(
    domain,
    route,
    scope.projectId,
    identity,
    scope.inputId ?? null,
  );
  const checkProject = async () => {
    if (
      (await domain.content.platform.getProject(actor, scope.projectId))
        .deleted_at
    )
      denied();
  };
  await checkProject();
  const local =
    input.localFile?.grantId === ref.id ? input.localFile : undefined;
  const { offset } = position;
  const limit = Math.min(select.limit ?? 3000, 3500);
  const options = { path: select.entry, offset, limit };
  if (!local) denied();
  const page = await files.forAgent(local, scope.projectId, author, options);
  await checkProject();
  files.validate(local, scope.projectId, author);
  const { reference, location } = page;
  const revision = reference.version;
  if ("entries" in page && page.entries) {
    requireView(request, "entries");
    return entriesPage(
      page.listingVersion,
      { reference, location, total: page.total },
      page.entries,
      offset,
      offset + page.entries.length < page.total,
    );
  }
  requireView(request, "text");
  if (!("text" in page) || page.text === undefined)
    invalid("此原件没有可读文本。");
  const end = offset + page.text.length;
  return {
    view: "text",
    revision,
    value: {
      reference,
      location,
      text: page.text,
      totalCharacters: page.total,
      offset,
      end,
    },
    next: page.hasMore ? { offset: end } : undefined,
  };
}

export function readResource(
  domain: PlatformAgentDomain,
  route: HostInvocation,
  scope: ToolScope,
  request: NativeRead,
) {
  const files = request.ref.source === "host:morphz-files";
  const position = positionOf(route, request);
  return domain.authority.withInvocation(
    route,
    async (actor, source, identity, authorizeAction) => {
      if (
        !scope.platform ||
        source.projectId !== scope.projectId ||
        source.kind !== scope.platformSource ||
        (source.inputId ?? undefined) !== scope.inputId ||
        source.delegatedOriginContextId !== scope.delegatedReaderContextId
      )
        denied();
      await authorizeAction?.("native-read");
      const page = files
        ? await filePage(
            domain,
            actor,
            route,
            scope,
            identity,
            request,
            position,
          )
        : request.ref.source === "host:morphz-apps"
          ? await applicationPage(domain, actor, scope, request, position)
          : await objectPage(domain, actor, scope, request, position);
      if (request.ref.revision && request.ref.revision !== page.revision)
        throw new DomainError("conflict", "原件版本已变化。");
      if (size(page.value) > maxBytes) invalid("单条内容超过读取预算。");
      return {
        protocol: 1,
        ref: { ...request.ref, revision: page.revision },
        view: page.view,
        value: page.value,
        next_cursor: page.next
          ? cursorFor(route, request, page.view, page.revision, page.next)
          : null,
      };
    },
    !files && scope.delegatedReaderContextId ? "reader" : undefined,
  );
}
