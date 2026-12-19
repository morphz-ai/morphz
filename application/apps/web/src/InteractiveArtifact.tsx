import { useLayoutEffect, useRef, useState } from "react";
import {
  Plus,
  Trash2,
  Table2,
  ListTodo,
  ChartNoAxesColumn,
} from "lucide-react";
import { CollectionSearch } from "./CollectionSearch.js";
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
import { t, useLocale } from "./i18n/index.js";
import { compareLocaleStrings, formatNumber } from "./i18n/format.js";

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
  useLocale();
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
              ? t("common.interactive.yes")
              : t("common.interactive.no")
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
          : compareLocaleStrings(String(x ?? ""), String(y ?? ""));
      return sort.desc ? -n : n;
    });
  const viewLabels = {
    table: t("common.interactive.view.table"),
    form: t("common.interactive.view.form"),
    report: t("common.interactive.view.report"),
  };
  const fieldTypeLabels = {
    text: t("common.interactive.fieldType.text"),
    number: t("common.interactive.fieldType.number"),
    boolean: t("common.interactive.fieldType.boolean"),
  };
  return (
    <section ref={surface} className="interactive-artifact">
      <div className="interactive-toolbar">
        <div
          className="filter-tabs"
          role="group"
          aria-label={t("common.interactive.viewsAriaLabel")}
        >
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
              {viewLabels[mode]}
            </Button>
          ))}
        </div>
        {layout === "table" && (
          <CollectionSearch
            className="interactive-search-field"
            label={t("common.interactive.filterRecords")}
            clearLabel={t("common.interactive.clearFilterAriaLabel")}
            placeholder={t("common.interactive.filterRecords")}
            value={query}
            onChange={setQuery}
          />
        )}
        <span className="muted">
          {t("common.interactive.recordCount", {
            count:
              layout === "table" && query.trim()
                ? `${visible.length} / ${value.rows.length}`
                : value.rows.length,
          })}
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
            {t("common.interactive.addRecord")}
          </Button>
        )}
      </div>
      {onChange ? (
        <details className="interactive-description">
          <summary>
            {value.description
              ? t("common.interactive.descriptionFilled")
              : t("common.interactive.descriptionOptional")}
          </summary>
          <label className="field">
            <Textarea
              aria-label={t("common.interactive.description")}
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
          <summary>{t("common.interactive.fieldSettings")}</summary>
          {value.columns.map((column) => (
            <div className="interactive-field" key={column.id}>
              <Input
                className={
                  showValidation && !column.title.trim()
                    ? "interactive-cell-invalid"
                    : undefined
                }
                aria-label={t("common.interactive.fieldNameAriaLabel", {
                  id: column.id,
                })}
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
              <span>{fieldTypeLabels[column.type]}</span>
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
                {t("common.interactive.required")}
              </label>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("common.interactive.deleteFieldAriaLabel", {
                  title: column.title,
                })}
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
                          text: t("common.interactive.defaultFieldTitle.text"),
                          number: t(
                            "common.interactive.defaultFieldTitle.number",
                          ),
                          boolean: t(
                            "common.interactive.defaultFieldTitle.boolean",
                          ),
                        }[type],
                        type,
                        required: false,
                      },
                    ],
                  })
                }
              >
                <Plus />
                {t("common.interactive.addField", {
                  type: fieldTypeLabels[type],
                })}
              </Button>
            ))}
          </div>
          <label className="field interactive-default-layout">
            {t("common.interactive.defaultLayout")}
            <Select
              aria-label={t("common.interactive.defaultLayout")}
              value={value.layout}
              onChange={(e) => {
                const next = e.target.value as InteractiveContent["layout"];
                setLayout(next);
                onChange({ ...value, layout: next });
              }}
            >
              <option value="table">{viewLabels.table}</option>
              <option value="form">{viewLabels.form}</option>
              <option value="report">{viewLabels.report}</option>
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
                  {onChange && (
                    <th>{t("common.interactive.actionsColumn")}</th>
                  )}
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
                          !onChange && onRequestEdit
                            ? t("common.interactive.doubleClickToEdit")
                            : undefined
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
                          aria-label={t(
                            "common.interactive.deleteRecordAriaLabel",
                            { id: row.id },
                          )}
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
                  ? t("common.interactive.noMatches")
                  : onChange
                    ? t("common.interactive.emptyDraft")
                    : t("common.interactive.empty")}
                {query.trim() && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setQuery("")}
                  >
                    {t("common.interactive.clearFilter")}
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
              {t("common.interactive.recordLabel")}
              <Select
                aria-label={t("common.interactive.selectRecord")}
                value={selected?.id ?? ""}
                onChange={(e) => setRowId(e.target.value)}
              >
                {value.rows.map((r, i) => (
                  <option value={r.id} key={r.id}>
                    {String(
                      r.cells[value.columns[0]!.id] ??
                        t("common.interactive.recordFallbackTitle", {
                          index: i + 1,
                        }),
                    )}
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
            <p className="muted">{t("common.interactive.emptyDraft")}</p>
          )}
        </div>
      )}
      {layout === "report" && (
        <div className="interactive-report">
          <div>
            <span>{t("common.interactive.totalCount")}</span>
            <strong>{value.rows.length}</strong>
          </div>
          {interactiveSummary(value).map((s) => (
            <div key={s.id}>
              <span>
                {t("common.interactive.sumSuffix", { title: s.title })}
              </span>
              <strong>{formatNumber(s.sum)}</strong>
              <small>
                {t("common.interactive.meanStats", {
                  count: s.count,
                  mean:
                    s.mean !== undefined && s.mean !== null
                      ? formatNumber(s.mean, { maximumFractionDigits: 2 })
                      : "—",
                })}
              </small>
            </div>
          ))}
          <p className="muted">
            {onChange
              ? t("common.interactive.reportFootnoteDraft")
              : t("common.interactive.reportFootnoteVersion")}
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
                {t("common.interactive.deleteColumnTitle", {
                  title: pendingDeleteColumn.title,
                })}
              </DialogTitle>
              <DialogClose onClick={() => setPendingDeleteColumn(null)} />
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                {filledCount > 0
                  ? t("common.interactive.deleteColumnFilledDesc", {
                      count: filledCount,
                    })
                  : t("common.interactive.deleteColumnEmptyDesc")}
              </DialogDescription>
            </DialogBody>
            <DialogFooter>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setPendingDeleteColumn(null)}
              >
                {t("common.interactive.cancel")}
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
                {t("common.interactive.confirmDelete")}
              </Button>
            </DialogFooter>
          </Dialog>
        );
      })()}
    </section>
  );
}
