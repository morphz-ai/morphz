import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { StandardsPage } from "../../components/StandardsPage";

export const metadata: Metadata = buildPageMetadata({
  locale: "en",
  basePath: "/standards",
  title: "Open Technical Standards",
  description: "4 families and 12 open technical Drafts for durable cognition, causal agent experience, Cognitive Applications, Yao, and cognitive exchange.",
});

export default function EnglishStandardsPage() {
  return <StandardsPage locale="en" />;
}
