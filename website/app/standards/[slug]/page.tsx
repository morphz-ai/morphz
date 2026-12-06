import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { buildPageMetadata } from "@/lib/seo";
import { standardFor, standardsFor } from "@/lib/standards";
import { StandardsArticle } from "../../components/StandardsArticle";

export function generateStaticParams() {
  return standardsFor("zh").map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const standard = standardFor("zh", slug);
  if (!standard) return {};
  return buildPageMetadata({
    locale: "zh",
    basePath: `/standards/${slug}`,
    title: standard.title,
    description: standard.description,
    type: "article",
  });
}

export default async function ChineseStandardPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const standard = standardFor("zh", slug);
  if (!standard) notFound();
  return <StandardsArticle locale="zh" standard={standard} />;
}
