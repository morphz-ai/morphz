import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { docFor, docsFor } from "@/lib/docs";
import { buildPageMetadata } from "@/lib/seo";
import { DocArticle } from "../../components/DocsShell";

export function generateStaticParams() {
  return docsFor("zh").map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const doc = docFor("zh", slug);
  if (!doc) return {};
  return buildPageMetadata({
    locale: "zh",
    basePath: `/docs/${slug}`,
    title: doc.title,
    description: doc.description,
    type: "article",
  });
}

export default async function ChineseDocPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const doc = docFor("zh", slug);
  if (!doc) notFound();
  return <DocArticle locale="zh" doc={doc} />;
}
