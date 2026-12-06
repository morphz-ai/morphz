import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { LandingPage } from "./components/LandingPage";

export const metadata: Metadata = buildPageMetadata({
  locale: "zh",
  basePath: "/",
  title: "面向持久智能体的结构化上下文运行时",
  description:
    "Morphz 是面向持久智能体的开源 Rust 结构化上下文运行时：提供上下文事务、多会话并发调度、跨设备原生沙箱与可替换模型路由。",
});

export default function Home() {
  return <LandingPage locale="zh" />;
}
