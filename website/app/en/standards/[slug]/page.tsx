import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { buildPageMetadata } from "@/lib/seo";
import { standardFor, standardsFor } from "@/lib/standards";
import { StandardsArticle } from "../../../components/StandardsArticle";

export function generateStaticParams() {
  return standardsFor("en").map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const standard = standardFor("en", slug);
  if (!standard) return {};
  return buildPageMetadata({
    locale: "en",
    basePath: `/standards/${slug}`,
    title: standard.title,
    description: standard.description,
    type: "article",
  });
}

export default async function EnglishStandardPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const standard = standardFor("en", slug);
  if (!standard) notFound();
  return <StandardsArticle locale="en" standard={standard} />;
}
