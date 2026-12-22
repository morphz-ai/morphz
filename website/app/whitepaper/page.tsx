import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { WhitepaperHub } from "../components/WhitepaperPage";

export const metadata: Metadata = buildPageMetadata({
  locale: "zh",
  basePath: "/whitepaper",
  title: "技术与认知范式白皮书",
  description: "Morphz 2026 年 12 月版技术白皮书，从系统架构视角解析结构化上下文、原生并发运行时、Agent Cell 有状态架构与下一代模型认知训练，支持在线阅读与 PDF 下载。",
});

export default function ChineseWhitepapersPage() {
  return <WhitepaperHub locale="zh" />;
}
