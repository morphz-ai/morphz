import { useLayoutEffect, useRef, useState } from "react";
import {
  Plus,
  Trash2,
  Table2,
  ListTodo,
  ChartNoAxesColumn,
  Search,
  X,
} from "lucide-react";
import {
  interactiveSummary,
  type InteractiveContent,
} from "../../../packages/core/src/interactive.js";
import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  Textarea,
} from "./components/ui/index.js";

export function InteractiveArtifact({
  value,
  onChange,
  showValidation = false,
  onRequestEdit,
  initialFocusCell,
  onInitialFocusHandled,
}: {
  value: InteractiveContent;
  onChange?: (value: InteractiveContent) => void;
  showValidation?: boolean;
  onRequestEdit?: (cell?: { rowId: string; columnId: string }) => void;
  initialFocusCell?: { rowId: string; columnId: string } | null;
  onInitialFocusHandled?: () => void;
}) {
  const [layout, setLayout] = useState(value.layout),
    [query, setQuery] = useState(""),
    [sort, setSort] = useState<{ column: string; desc: boolean } | null>(null),
    [rowId, setRowId] = useState(value.rows[0]?.id ?? "");
  const [pendingDeleteColumn, setPendingDeleteColumn] = useState<
    InteractiveContent["columns"][number] | null
  >(null);
  const selected = value.rows.find((r) => r.id === rowId) ?? value.rows[0];
  const surface = useRef<HTMLElement>(null);
  const focusRow = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = focusRow.current;
    if (!id) return;
    const row = Array.from(
      surface.current?.querySelectorAll<HTMLElement>("[data-row-id]") ?? [],
    ).find((element) => element.dataset.rowId === id);
    const field = row?.querySelector<HTMLInputElement>("input");
    if (field) {
      field.focus();
      field.scrollIntoView({ block: "nearest" });
      focusRow.current = null;
    }
  }, [value.rows]);
  useLayoutEffect(() => {
    if (!onChange || !initialFocusCell) return;
    const field = surface.current?.querySelector<HTMLInputElement>(
      `[data-row-id="${CSS.escape(initialFocusCell.rowId)}"] [data-column-id="${CSS.escape(initialFocusCell.columnId)}"] input`,
    );
    if (field) {
      field.focus();
      field.scrollIntoView({ block: "nearest" });
      onInitialFocusHandled?.();
    }
  }, [initialFocusCell, onChange, onInitialFocusHandled]);
  function cellInvalid(
    row: InteractiveContent["rows"][number],
    column: InteractiveContent["columns"][number],
  ) {
    if (!showValidation) return false;
    const cell = row.cells[column.id];
    if (cell === null || cell === undefined || cell === "") {
      return column.required;
    }
    if (column.type === "number") {
      return typeof cell !== "number" || Number.isNaN(cell);
    }
    if (column.type === "text") return typeof cell !== "string";
    if (column.type === "boolean") return typeof cell !== "boolean";
    return false;
  }
  function addRow() {
    const id = crypto.randomUUID();
    setQuery("");
    setSort(null);
    setRowId(id);
    if (layout === "report") setLayout("table");
    focusRow.current = id;
    onChange?.({ ...value, rows: [...value.rows, { id, cells: {} }] });
  }
  function changeCell(
    row: string,
    column: string,
    cell: string | number | boolean | null,
  ) {
    onChange?.({
      ...value,
      rows: value.rows.map((r) =>
        r.id === row ? { ...r, cells: { ...r.cells, [column]: cell } } : r,
      ),
    });
  }
  function cellInput(
    row: InteractiveContent["rows"][number],
    column: InteractiveContent["columns"][number],
  ) {
    const cell = row.cells[column.id];
    if (!onChange)
      return (
        <span>
          {typeof cell === "boolean"
            ? cell
              ? "是"
              : "否"
            : String(cell ?? "—")}
        </span>
      );
    const invalid = cellInvalid(row, column);
    return column.type === "boolean" ? (
      <Checkbox
        unstyled
        aria-label={`${column.title} ${row.id}`}
        checked={cell === true}
        onChange={(e) => changeCell(row.id, column.id, e.target.checked)}
      />
    ) : (
      <Input
        unstyled
        className={invalid ? "interactive-cell-invalid" : undefined}
        aria-label={`${column.title} ${row.id}`}
        aria-invalid={invalid || undefined}
        type={column.type === "number" ? "number" : "text"}
        required={column.required}
        value={typeof cell === "string" || typeof cell === "number" ? cell : ""}
        onChange={(e) =>
          changeCell(
            row.id,
            column.id,
            e.target.value === ""
              ? null
              : column.type === "number"
                ? Number(e.target.value)
                : e.target.value,
          )
        }
      />
    );
  }
  const visible = value.rows
    .filter(
      (r) =>
        !query.trim() ||
        Object.values(r.cells).some((v) =>
          String(v ?? "")
            .toLocaleLowerCase()
            .includes(query.toLocaleLowerCase()),
        ),
    )
    .sort((a, b) => {
      if (!sort) return 0;
      const x = a.cells[sort.column],
        y = b.cells[sort.column];
      const n =
        typeof x === "number" && typeof y === "number"
          ? x - y
          : String(x ?? "").localeCompare(String(y ?? ""));
      return sort.desc ? -n : n;
    });
  return (
    <section ref={surface} className="interactive-artifact">
      <div className="interactive-toolbar">
        <div className="filter-tabs" role="group" aria-label="表格视图">
          {(["table", "form", "report"] as const).map((mode) => (
            <Button
              unstyled
              key={mode}
              aria-pressed={layout === mode}
              onClick={() => {
                setLayout(mode);
              }}
            >
              {mode === "table" ? (
                <Table2 />
              ) : mode === "form" ? (
                <ListTodo />
              ) : (
                <ChartNoAxesColumn />
              )}
              {{ table: "表格", form: "记录", report: "统计" }[mode]}
            </Button>
          ))}
        </div>
        {layout === "table" && (
          <label className="interactive-search-field">
            <Search size={14} />
            <Input
              unstyled
              aria-label="筛选记录"
              placeholder="筛选记录"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <Button unstyled aria-label="清除记录筛选" onClick={() => setQuery("")}>
                <X size={14} />
              </Button>
            )}
          </label>
        )}
        <span className="muted">
          {layout === "table" && query.trim()
            ? `${visible.length} / ${value.rows.length}`
            : value.rows.length}{" "}
          条记录
        </span>
        {onChange && (
          <Button
            variant="outline"
            size="sm"
            className="outline-button"
            disabled={value.rows.length >= 1000}
            onClick={addRow}
          >
            <Plus />
            添加记录
          </Button>
        )}
      </div>
      {onChange ? (
        <details className="interactive-description">
          <summary>说明{value.description ? " · 已填写" : " · 可选"}</summary>
          <label className="field">
            <Textarea
              aria-label="说明"
              rows={2}
              value={value.description}
              onChange={(e) =>
                onChange({ ...value, description: e.target.value })
              }
            />
          </label>
        </details>
      ) : (
        value.description && <p>{value.description}</p>
      )}
      {onChange && (
        <details className="interactive-fields">
          <summary>字段设置</summary>
          {value.columns.map((column) => (
            <div className="interactive-field" key={column.id}>
              <Input
                className={
                  showValidation && !column.title.trim()
                    ? "interactive-cell-invalid"
                    : undefined
                }
                aria-label={`字段名称 ${column.id}`}
                aria-invalid={
                  (showValidation && !column.title.trim()) || undefined
                }
                value={column.title}
                onChange={(e) =>
                  onChange({
                    ...value,
                    columns: value.columns.map((c) =>
                      c.id === column.id ? { ...c, title: e.target.value } : c,
                    ),
                  })
                }
              />
              <span>
                {{ text: "文本", number: "数字", boolean: "勾选" }[column.type]}
              </span>
              <label>
                <Checkbox
                  checked={column.required}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      columns: value.columns.map((c) =>
                        c.id === column.id
                          ? { ...c, required: e.target.checked }
                          : c,
                      ),
                    })
                  }
                />
                必填
              </label>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`删除字段 ${column.title}`}
                disabled={value.columns.length === 1}
                onClick={() => setPendingDeleteColumn(column)}
              >
                <Trash2 />
              </Button>
            </div>
          ))}
          <div className="inline">
            {(["text", "number", "boolean"] as const).map((type) => (
              <Button
                variant="secondary"
                size="sm"
                key={type}
                disabled={value.columns.length >= 24}
                onClick={() =>
                  onChange({
                    ...value,
                    columns: [
                      ...value.columns,
                      {
                        id: crypto.randomUUID(),
                        title: {
                          text: "文本",
                          number: "数值",
                          boolean: "完成",
                        }[type],
                        type,
                        required: false,
                      },
                    ],
                  })
                }
              >
                <Plus />
                添加{{ text: "文本", number: "数字", boolean: "勾选" }[type]}
              </Button>
            ))}
          </div>
          <label className="field interactive-default-layout">
            默认打开视图
            <Select
              aria-label="默认打开视图"
              value={value.layout}
              onChange={(e) => {
                const next = e.target.value as InteractiveContent["layout"];
                setLayout(next);
                onChange({ ...value, layout: next });
              }}
            >
              <option value="table">表格</option>
              <option value="form">记录</option>
              <option value="report">统计</option>
            </Select>
          </label>
        </details>
      )}
      {layout === "table" && (
        <>
          <div className="interactive-table">
            <table>
              <thead>
                <tr>
                  {value.columns.map((c) => (
                    <th
                      key={c.id}
                      aria-sort={
                        sort?.column === c.id
                          ? sort.desc
                            ? "descending"
                            : "ascending"
                          : "none"
                      }
                    >
                      <Button
                        unstyled
                        onClick={() =>
                          setSort({
                            column: c.id,
                            desc: sort?.column === c.id ? !sort.desc : false,
                          })
                        }
                      >
                        {c.title}
                        {c.required ? " *" : ""}
                        {sort?.column === c.id ? (sort.desc ? " ↓" : " ↑") : ""}
                      </Button>
                    </th>
                  ))}
                  {onChange && <th>操作</th>}
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => (
                  <tr key={row.id} data-row-id={row.id}>
                    {value.columns.map((c) => (
                      <td
                        key={c.id}
                        data-column-id={c.id}
                        title={
                          !onChange && onRequestEdit ? "双击进入编辑" : undefined
                        }
                        onDoubleClick={
                          !onChange && onRequestEdit
                            ? () =>
                                onRequestEdit({
                                  rowId: row.id,
                                  columnId: c.id,
                                })
                            : undefined
                        }
                      >
                        {cellInput(row, c)}
                      </td>
                    ))}
                    {onChange && (
                      <td>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`删除记录 ${row.id}`}
                          onClick={() =>
                            onChange({
                              ...value,
                              rows: value.rows.filter((r) => r.id !== row.id),
                            })
                          }
                        >
                          <Trash2 />
                        </Button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            {!visible.length && (
              <p className="interactive-empty">
                {query.trim()
                  ? "没有匹配的记录。"
                  : onChange
                    ? "暂无记录"
                    : "暂无记录。"}
                {query.trim() && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setQuery("")}
                  >
                    清除筛选
                  </Button>
                )}
              </p>
            )}
          </div>
        </>
      )}
      {layout === "form" && (
        <div className="interactive-form" data-row-id={selected?.id}>
          {!!value.rows.length && (
            <label className="field">
              记录
              <Select
                aria-label="选择记录"
                value={selected?.id ?? ""}
                onChange={(e) => setRowId(e.target.value)}
              >
                {value.rows.map((r, i) => (
                  <option value={r.id} key={r.id}>
                    {String(r.cells[value.columns[0]!.id] ?? `记录 ${i + 1}`)}
                  </option>
                ))}
              </Select>
            </label>
          )}
          {selected ? (
            value.columns.map((c) => (
              <label className="field" key={c.id}>
                {c.title}
                {c.required ? " *" : ""}
                {cellInput(selected, c)}
              </label>
            ))
          ) : (
            <p className="muted">暂无记录</p>
          )}
        </div>
      )}
      {layout === "report" && (
        <div className="interactive-report">
          <div>
            <span>记录数</span>
            <strong>{value.rows.length}</strong>
          </div>
          {interactiveSummary(value).map((s) => (
            <div key={s.id}>
              <span>{s.title} · 合计</span>
              <strong>{s.sum.toLocaleString()}</strong>
              <small>
                {s.count} 个有效数值 · 均值{" "}
                {s.mean?.toLocaleString(undefined, {
                  maximumFractionDigits: 2,
                }) ?? "—"}
              </small>
            </div>
          ))}
          <p className="muted">
            根据{onChange ? "当前草稿" : "当前版本"}计算，空值不计入均值。
          </p>
        </div>
      )}
      {onChange && pendingDeleteColumn && (() => {
        const filledCount = value.rows.filter((r) => {
          const val = r.cells[pendingDeleteColumn.id];
          return val !== null && val !== undefined && val !== "";
        }).length;
        return (
          <Dialog
            open
            size="sm"
            onClose={() => setPendingDeleteColumn(null)}
            aria-labelledby="delete-column-title"
          >
            <DialogHeader>
              <DialogTitle id="delete-column-title">
                删除字段「{pendingDeleteColumn.title}」？
              </DialogTitle>
              <DialogClose onClick={() => setPendingDeleteColumn(null)} />
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                {filledCount > 0
                  ? `当前有 ${filledCount} 条记录包含该字段数据，删除后这些内容将被清空（保存版本前可通过取消编辑恢复）。`
                  : "该字段当前没有已填数据，确认从表格结构中移除？"}
              </DialogDescription>
            </DialogBody>
            <DialogFooter>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setPendingDeleteColumn(null)}
              >
                取消
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={() => {
                  const deletedId = pendingDeleteColumn.id;
                  setPendingDeleteColumn(null);
                  onChange({
                    ...value,
                    columns: value.columns.filter((c) => c.id !== deletedId),
                    rows: value.rows.map((r) => ({
                      ...r,
                      cells: Object.fromEntries(
                        Object.entries(r.cells).filter(([id]) => id !== deletedId),
                      ),
                    })),
                  });
                }}
              >
                确认删除
              </Button>
            </DialogFooter>
          </Dialog>
        );
      })()}
    </section>
  );
}
