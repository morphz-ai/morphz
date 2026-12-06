import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { docFor, docsFor } from "@/lib/docs";
import { buildPageMetadata } from "@/lib/seo";
import { DocArticle } from "../../../components/DocsShell";

export function generateStaticParams() {
  return docsFor("en").map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const doc = docFor("en", slug);
  if (!doc) return {};
  return buildPageMetadata({
    locale: "en",
    basePath: `/docs/${slug}`,
    title: doc.title,
    description: doc.description,
    type: "article",
  });
}

export default async function EnglishDocPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const doc = docFor("en", slug);
  if (!doc) notFound();
  return <DocArticle locale="en" doc={doc} />;
}
