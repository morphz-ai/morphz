import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { DownloadPage } from "../components/ProjectPages";

export const metadata: Metadata = buildPageMetadata({
  locale: "zh",
  basePath: "/download",
  title: "下载与运行",
  description: "在 macOS、Linux 或 Windows 上独立运行 Morphz 原生运行时、终端界面与 Web 控制台，或通过 HTTP/WS 与 SDK 嵌入智能体系统。",
});

export default function ChineseDownloadPage() {
  return <DownloadPage locale="zh" />;
}
