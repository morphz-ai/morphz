import type { Metadata } from "next";
import { absoluteUrl, buildPageMetadata } from "@/lib/seo";
import { paperPdf } from "@/lib/site";
import { PaperPage } from "../components/ProjectPages";

const abstractZh =
  "论文给出 Morphz 计算模型的形式定义、实现边界与分层实验：大语言模型在智能体自有的结构化上下文上求值认知符号，确定性运行时保留对权限、版本、真实观察与权威状态提交的控制。";

export const metadata: Metadata = buildPageMetadata({
  locale: "zh",
  basePath: "/paper",
  title: "论文：结构化上下文上的非确定性认知符号求值",
  description: "Morphz 计算模型、实现边界与分层实验的双语预印本。",
  type: "article",
  authors: ["Raymond Ren"],
  other: {
    citation_title: "结构化上下文上的非确定性认知符号求值",
    citation_author: "Raymond Ren",
    citation_publication_date: "2026",
    citation_language: "zh-CN",
    citation_pdf_url: absoluteUrl(paperPdf("zh")),
    citation_abstract: abstractZh,
  },
});

export default function ChinesePaperPage() {
  return <PaperPage locale="zh" />;
}
