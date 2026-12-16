"use client";

import { useState } from "react";
import type { Locale } from "@/lib/docs";
import { CodeHighlight } from "./CodeHighlight";

const transaction = `(context-tx
  (base-version 12)
  (reason "absorbed test log")
  (derive test-result
    (from @e42) (tests passed))
  (revise release
    (goal ship-v1) (stage packaging))
  (relate test-result supports release)
  (retire @e42))`;

const labels = {
  zh: {
    title: "发布任务",
    example: "修订示例",
    result: "回归测试通过",
    before: "等待测试",
    after: "准备打包",
    source: "依据",
    status: "日志已移出当前上下文，仍可查阅原文。",
    show: "展开事务",
    hide: "收起事务",
    log: "回归测试日志（示例节选）",
    note: "模型从日志中提取测试结论，作为修订发布进度的依据。打包尚未开始。",
    commit: "内核校验版本和引用。全部操作通过后一起提交，否则保留原版本。",
  },
  en: {
    title: "Release task",
    example: "Example revision",
    result: "Regression tests passed",
    before: "Awaiting tests",
    after: "Ready to package",
    source: "Source",
    status: "Removed from active context, kept in history.",
    show: "View transaction",
    hide: "Hide transaction",
    log: "Regression test log (sample excerpt)",
    note: "The test result supports the new release stage. Packaging has not started yet.",
    commit: "The kernel checks the version and references. The changes commit together or the previous version stands.",
  },
} as const;

export function RevisionExample({ locale }: { locale: Locale }) {
  const t = labels[locale];
  const [detail, setDetail] = useState<"source" | "transaction" | null>(null);
  const sourceOpen = detail === "source";
  const txOpen = detail === "transaction";

  return (
    <figure className="revision" aria-labelledby="revision-title">
      <figcaption id="revision-title">
        <strong>{t.title}</strong>
        <span>{t.example}</span>
        <code>v12 <span aria-hidden="true">→</span> v13</code>
      </figcaption>
      <div className="revision__changes">
        <div className="revision__row revision__event">
          <code>@e42</code>
          <span>{t.result}</span>
        </div>
        <div className="revision__row revision__previous">
          <code>v12</code>
          <del>{t.before}</del>
        </div>
        <div className="revision__row revision__current">
          <code>v13</code>
          <strong>{t.after}</strong>
          <button type="button" aria-label={`${t.source} @e42`} aria-controls="revision-log" aria-expanded={sourceOpen}
            onClick={() => setDetail(sourceOpen ? null : "source")}>
            <span>{t.source}</span> <code>@e42</code>
          </button>
        </div>
      </div>
      <div id="revision-log" className="revision__detail" hidden={!sourceOpen}>
        <strong>{t.log}</strong>
        <pre><code>regression: PASS{"\n"}exit code: 0</code></pre>
        <p>{t.note}</p>
      </div>
      <div className="revision__summary">
        <p>{t.status}</p>
        <button type="button" aria-controls="revision-tx" aria-expanded={txOpen}
          onClick={() => setDetail(txOpen ? null : "transaction")}>
          {txOpen ? t.hide : t.show}
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="m3 6 5 5 5-5" stroke="currentColor" strokeWidth="1.6" />
          </svg>
        </button>
      </div>
      <div id="revision-tx" className="revision__detail" hidden={!txOpen}>
        <pre><CodeHighlight code={transaction} lang="yao" /></pre>
        <p>{t.commit}</p>
      </div>
    </figure>
  );
}
