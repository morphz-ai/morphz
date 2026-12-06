import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { StandardsPage } from "../components/StandardsPage";

export const metadata: Metadata = buildPageMetadata({
  locale: "zh",
  basePath: "/standards",
  title: "开放规范",
  description: "面向持久认知、因果经验、认知应用、Yao 与认知交换的 4 大规范族、12 份开放技术规范草案。",
});

export default function ChineseStandardsPage() {
  return <StandardsPage locale="zh" />;
}
