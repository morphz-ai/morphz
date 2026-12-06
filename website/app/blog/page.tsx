import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { BlogIndex } from "../components/BlogShell";

export const metadata: Metadata = buildPageMetadata({
  locale: "zh",
  basePath: "/blog",
  title: "技术文章",
  description: "Morphz 关于智能体结构化上下文、并发调度、工具执行与计算模型的技术文章。",
});

export default function ChineseBlogPage() {
  return <BlogIndex locale="zh" />;
}
