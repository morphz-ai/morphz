/** Stream UTF-8 CSV and retain only one bounded record. Newlines and
 * doubled quotes inside a quoted field are part of that field. */
export async function browserCsvStats(
  file: Blob,
  sumColumn: string | undefined,
  signal?: AbortSignal,
) {
  let header: string[] | undefined;
  let column = -1;
  let rows = 0;
  let sum = 0;
  let numericValues = 0;
  let cells: string[] = [];
  let cell = "";
  let recordLength = 0;
  let quoted = false;
  let afterQuote = false;
  let skipLf = false;

  function endCell() {
    cells.push(cell);
    cell = "";
    afterQuote = false;
    if (cells.length > 4096)
      throw new Error("CSV 的单行列数超过浏览器处理上限。");
  }
  function endRow() {
    endCell();
    if (!header) {
      header = cells;
      if (sumColumn !== undefined) {
        column = header.indexOf(sumColumn);
        if (column < 0 || header.lastIndexOf(sumColumn) !== column)
          throw new Error("请指定唯一的数值列名。");
      }
    } else {
      if (cells.length !== header.length)
        throw new Error("CSV 数据行的列数与表头不一致。");
      rows++;
      const value = cells[column]?.trim();
      if (value && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/iu.test(value)) {
        const number = Number(value);
        if (Number.isFinite(number)) {
          sum += number;
          numericValues++;
        }
      }
    }
    cells = [];
    recordLength = 0;
  }

  const reader = file
    .stream()
    .pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))
    .getReader();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      for (const character of chunk.value) {
        if (skipLf) {
          skipLf = false;
          if (character === "\n") continue;
        }
        if (++recordLength > 1024 * 1024)
          throw new Error("CSV 的单条记录超过浏览器处理上限。");
        if (quoted) {
          if (character === '"') {
            quoted = false;
            afterQuote = true;
          } else cell += character;
          continue;
        }
        if (afterQuote && character === '"') {
          cell += character;
          quoted = true;
          afterQuote = false;
        } else if (character === ",") {
          endCell();
        } else if (character === "\r" || character === "\n") {
          endRow();
          skipLf = character === "\r";
        } else if (!afterQuote && !cell && character === '"') {
          quoted = true;
        } else if (afterQuote || character === '"') {
          throw new Error("CSV 引号格式无效。");
        } else cell += character;
      }
    }
    if (quoted) throw new Error("CSV 的引号尚未闭合。");
    if (recordLength > 0) endRow();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  if (!Number.isFinite(sum)) throw new Error("列的合计超出可表示的数值范围。");
  return {
    rows,
    columns: header?.length ?? 0,
    ...(sumColumn === undefined
      ? {}
      : { sum_column: sumColumn, sum, numeric_values: numericValues }),
  };
}
