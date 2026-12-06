import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { DownloadPage } from "../../components/ProjectPages";

export const metadata: Metadata = buildPageMetadata({
  locale: "en",
  basePath: "/download",
  title: "Download and Run",
  description: "Run Morphz natively on macOS, Linux, or Windows with its TUI and embedded Dashboard, or embed into your agent stack via HTTP/WS and SDKs.",
});

export default function EnglishDownloadPage() {
  return <DownloadPage locale="en" />;
}
