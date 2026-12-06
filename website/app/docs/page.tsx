import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { DocsIndex } from "../components/DocsShell";

export const metadata: Metadata = buildPageMetadata({
  locale: "zh",
  basePath: "/docs",
  title: "产品文档",
  description: "Morphz 中文产品文档：快速开始、核心概念、集成接入、运维排障与 CLI 参考。",
});

export default function DocsPage() {
  return <DocsIndex locale="zh" />;
}
