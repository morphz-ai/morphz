import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { WhitepaperHub } from "../../components/WhitepaperPage";

export const metadata: Metadata = buildPageMetadata({
  locale: "en",
  basePath: "/whitepaper",
  title: "Technology & Cognition Whitepaper",
  description: "Morphz's December 2026 technical whitepaper covering self-maintained Structured Context, Selective Retirement, native multi-threaded concurrency, Agent Cell, and cognitive model training.",
});

export default function EnglishWhitepapersPage() {
  return <WhitepaperHub locale="en" />;
}
