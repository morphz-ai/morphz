import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { DocsIndex } from "../../components/DocsShell";

export const metadata: Metadata = buildPageMetadata({
  locale: "en",
  basePath: "/docs",
  title: "Documentation",
  description: "Morphz documentation: getting started, core concepts, API & SDK integration, operations, and CLI reference.",
});

export default function EnglishDocsPage() {
  return <DocsIndex locale="en" />;
}
