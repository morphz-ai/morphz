import { readTextEnd } from "./read-text-end.js";
import { DomainError } from "../../core/src/model.js";
import {
  interactiveText,
  type InteractiveRowsPage,
} from "../../core/src/interactive.js";
import type { NativeRead, ReadPosition } from "./native-resource-read.js";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const budget = 24 * 1024;

/** Offset counts matching rows of the pinned table, never a mutable head.
 * A large cell is continued within its original row and column. */
export function tablePage(
  page: InteractiveRowsPage,
  request: NativeRead,
  position: ReadPosition,
) {
  const { offset, part, inner } = position;
  const [first, last] = request.select.columns ?? [1, page.columns.length];
  if (last < first || last > page.columns.length || offset > page.matched)
    throw new DomainError("invalid", "表格行或列超出范围。");
  const columns = page.columns.slice(first - 1, last);
  const ids = new Set(columns.map((c) => c.id));
  const projected = page.rows.map((row) => ({
    id: row.id,
    cells: Object.fromEntries(
      Object.entries(row.cells).filter(([key]) => ids.has(key)),
    ),
  }));
  if (!projected.length && offset < page.matched)
    throw new DomainError("invalid", "表格页缺少预期的记录。");
  const revision = String(page.revision);
  const info = {
    kind: "interactive",
    contentId: page.contentId,
    objectId: page.objectId,
    title: page.title,
    headRevision: page.headRevision,
    layout: page.layout,
    total: page.total,
    matched: page.matched,
    offset,
  };
  const advance = (count: number) =>
    offset + count < page.matched ? { offset: offset + count } : undefined;
  if (request.view === "text") {
    const text = interactiveText({
      kind: "interactive",
      layout: page.layout,
      description: offset === 0 ? page.description : "",
      columns,
      rows: projected,
    });
    const end = readTextEnd(text, inner, 3500);
    return {
      view: "text" as const,
      revision,
      value: { ...info, text: text.slice(inner, end), start: inner, end },
      next:
        end < text.length ? { offset, inner: end } : advance(projected.length),
    };
  }
  const summaries = page.summaries.filter((s) => ids.has(s.id));
  const header = {
    ...info,
    columns,
    summaries,
    ...(bytes(page.description) < 2048
      ? { description: page.description }
      : { descriptionView: "text" }),
  };
  const rows = [];
  let length = bytes(header) + 16;
  for (const row of projected) {
    length += bytes(row) + 1;
    if (length > budget || part || inner) break;
    rows.push(row);
  }
  const view = "rows" as const;
  if (rows.length || offset === page.matched)
    return {
      view,
      revision,
      value: { ...header, rows },
      next: advance(rows.length),
    };
  // Never discard an oversized row, or let it consume the next row's offset.
  const row = projected[0];
  const column = columns[part];
  if (!row || !column) throw new DomainError("invalid", "表格续读位置无效。");
  const cell = row.cells[column.id];
  let value = cell;
  let continuation: Partial<ReadPosition> | undefined =
    part + 1 < columns.length ? { offset, part: part + 1 } : advance(1);
  if (typeof cell === "string") {
    const end = readTextEnd(cell, inner, 3200);
    value = cell.slice(inner, end);
    if (end < cell.length) continuation = { offset, part, inner: end };
  }
  return {
    view,
    revision,
    value: {
      ...info,
      columns: [column],
      summaries: summaries.filter((s) => s.id === column.id),
      descriptionView: "text",
      rows: [{ id: row.id, cells: { [column.id]: value } }],
      fragment: {
        column: first + part,
        start: inner,
        rowComplete: continuation?.offset !== offset,
      },
    },
    next: continuation,
  };
}
