import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { absoluteUrl, buildPageMetadata } from "@/lib/seo";
import { whitepaperFor, whitepapersFor } from "@/lib/whitepaper";
import { WhitepaperArticle } from "../../../components/WhitepaperPage";

export function generateStaticParams() {
  return whitepapersFor("en").map(({ slug }) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const wp = whitepaperFor("en", slug);
  if (!wp) return {};
  return buildPageMetadata({
    locale: "en",
    basePath: `/whitepaper/${slug}`,
    title: `${wp.title}: ${wp.subtitle}`,
    description: wp.description,
    type: "article",
    publishedTime: wp.published,
    authors: [wp.author],
    other: {
      citation_title: `${wp.title}: ${wp.subtitle}`,
      citation_author: wp.author,
      citation_publication_date: "2026-12",
      citation_language: "en",
      citation_pdf_url: absoluteUrl(wp.pdf),
      citation_abstract: wp.description,
    },
  });
}

export default async function EnglishWhitepaperDetailPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const wp = whitepaperFor("en", slug);
  if (!wp) notFound();
  return <WhitepaperArticle locale="en" whitepaper={wp} />;
}
