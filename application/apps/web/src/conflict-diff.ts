import type { Content } from "../../../packages/core/src/model.js";

export type DiffLine = {
  kind: "context" | "removed" | "added";
  text: string;
};

export type LineDiffResult = {
  lines: DiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
};

const MAX_LCS_CELLS = 160_000;

/** Format any artifact content into comparable human-readable lines without
 * dropping saved text or field values. */
export function formatArtifactComparable(title: string, content: Content): string {
  switch (content.kind) {
    case "document":
      return content.markdown;
    case "interactive": {
      const colNames = new Map(content.columns.map((c) => [c.id, c.title || c.id]));
      const lines: string[] = [
        `视图：${{ table: "表格", form: "记录", report: "统计" }[content.layout]}`,
        `说明：${content.description || "无"}`,
        `字段：${content.columns.map((c) => `${c.title}(${c.type}${c.required ? ",必填" : ""})`).join(" | ")}`,
      ];
      content.rows.forEach((row, index) => {
        const pairs = content.columns.map((col) => {
          const val = row.cells[col.id];
          const text =
            typeof val === "boolean"
              ? val
                ? "是"
                : "否"
              : val === null || val === undefined || val === ""
                ? "—"
                : String(val);
          return `${colNames.get(col.id) ?? col.id}: ${text}`;
        });
        lines.push(`第 ${index + 1} 行：${pairs.join(" · ")}`);
      });
      return lines.join("\n");
    }
    case "task": {
      const executionText =
        {
          planned: "待处理",
          active: "进行中",
          waiting: "等待",
          completed: "已完成",
          cancelled: "已取消",
        }[content.execution] ?? content.execution;
      const lines = [
        `状态：${executionText}`,
        `负责人：${content.assigneeId || "未指派"}`,
        `截止日期：${content.dueDate ?? "未设置"}`,
        `说明：${content.description || "无"}`,
      ];
      if (content.model) lines.push(`模型：${content.model}`);
      return lines.join("\n");
    }
    case "image":
      return `图片资源：${content.assetId}\n描述：${content.alt || "无"}`;
    case "website":
      return `网址：${content.url}\n说明：${content.description || "无"}`;
    default:
      return `${title}\n${JSON.stringify(content, null, 2)}`;
  }
}

/** Compute an exact line-by-line diff within a fixed DP cell budget, falling
 * back cleanly on oversized documents while preserving every latest line. */
export function computeLineDiff(
  latestText: string,
  draftText: string,
): LineDiffResult {
  const a = latestText.split("\n");
  const b = draftText.split("\n");
  const n = a.length;
  const m = b.length;

  let start = 0;
  while (start < n && start < m && a[start] === b[start]) start++;
  let endA = n - 1;
  let endB = m - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;

  for (let i = 0; i < start; i++) {
    lines.push({ kind: "context", text: a[i]! });
  }

  const midA = endA - start + 1;
  const midB = endB - start + 1;
  let truncated = false;

  if (midA > 0 || midB > 0) {
    if (midA * midB <= MAX_LCS_CELLS) {
      const width = midB + 1;
      const dp = new Uint32Array((midA + 1) * width);
      for (let i = midA - 1; i >= 0; i--) {
        for (let j = midB - 1; j >= 0; j--) {
          if (a[start + i] === b[start + j]) {
            dp[i * width + j] = dp[(i + 1) * width + (j + 1)]! + 1;
          } else {
            const down = dp[(i + 1) * width + j]!;
            const right = dp[i * width + (j + 1)]!;
            dp[i * width + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < midA && j < midB) {
        if (a[start + i] === b[start + j]) {
          lines.push({ kind: "context", text: a[start + i]! });
          i++;
          j++;
        } else if (
          dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!
        ) {
          lines.push({ kind: "removed", text: a[start + i]! });
          removed++;
          i++;
        } else {
          lines.push({ kind: "added", text: b[start + j]! });
          added++;
          j++;
        }
      }
      while (i < midA) {
        lines.push({ kind: "removed", text: a[start + i]! });
        removed++;
        i++;
      }
      while (j < midB) {
        lines.push({ kind: "added", text: b[start + j]! });
        added++;
        j++;
      }
    } else {
      truncated = true;
      for (let i = start; i <= endA; i++) {
        lines.push({ kind: "removed", text: a[i]! });
        removed++;
      }
      for (let j = start; j <= endB; j++) {
        lines.push({ kind: "added", text: b[j]! });
        added++;
      }
    }
  }

  for (let i = endA + 1; i < n; i++) {
    lines.push({ kind: "context", text: a[i]! });
  }

  return { lines, added, removed, truncated };
}
