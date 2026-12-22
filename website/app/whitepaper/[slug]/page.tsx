import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { absoluteUrl, buildPageMetadata } from "@/lib/seo";
import { whitepaperFor, whitepapersFor } from "@/lib/whitepaper";
import { WhitepaperArticle } from "../../components/WhitepaperPage";

export function generateStaticParams() {
  return whitepapersFor("zh").map(({ slug }) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const wp = whitepaperFor("zh", slug);
  if (!wp) return {};
  return buildPageMetadata({
    locale: "zh",
    basePath: `/whitepaper/${slug}`,
    title: `${wp.title}：${wp.subtitle}`,
    description: wp.description,
    type: "article",
    publishedTime: wp.published,
    authors: [wp.author],
    other: {
      citation_title: `${wp.title}：${wp.subtitle}`,
      citation_author: wp.author,
      citation_publication_date: "2026-12",
      citation_language: "zh-CN",
      citation_pdf_url: absoluteUrl(wp.pdf),
      citation_abstract: wp.description,
    },
  });
}

export default async function ChineseWhitepaperDetailPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const wp = whitepaperFor("zh", slug);
  if (!wp) notFound();
  return <WhitepaperArticle locale="zh" whitepaper={wp} />;
}
