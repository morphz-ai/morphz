import type { Metadata } from "next";
import { absoluteUrl, buildPageMetadata } from "@/lib/seo";
import { paperPdf } from "@/lib/site";
import { PaperPage } from "../../components/ProjectPages";

const abstractEn =
  "The paper defines the Morphz computational model, its implementation boundary, and layered experiments: an LLM evaluates cognitive symbols over agent-owned Structured Context while a deterministic runtime retains authority over capabilities, versions, real observations, and committed state.";

export const metadata: Metadata = buildPageMetadata({
  locale: "en",
  basePath: "/paper",
  title: "Paper: Nondeterministic Cognitive Symbol Evaluation",
  description: "The bilingual preprint defining the Morphz computational model, implementation boundary, and layered evidence.",
  type: "article",
  authors: ["Raymond Ren"],
  other: {
    citation_title: "Nondeterministic Cognitive Symbol Evaluation over Structured Context",
    citation_author: "Raymond Ren",
    citation_publication_date: "2026",
    citation_language: "en",
    citation_pdf_url: absoluteUrl(paperPdf("en")),
    citation_abstract: abstractEn,
  },
});

export default function EnglishPaperPage() {
  return <PaperPage locale="en" />;
}
