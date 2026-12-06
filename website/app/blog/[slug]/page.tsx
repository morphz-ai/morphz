import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { blogFor, blogsFor } from "@/lib/blog";
import { buildPageMetadata } from "@/lib/seo";
import { BlogArticle } from "../../components/BlogShell";

export function generateStaticParams() {
  return blogsFor("zh").map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const post = blogFor("zh", slug);
  if (!post) return {};
  return buildPageMetadata({
    locale: "zh",
    basePath: `/blog/${slug}`,
    title: post.title,
    description: post.description,
    type: "article",
    publishedTime: post.published,
    authors: [post.author],
  });
}

export default async function ChineseBlogPost({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = blogFor("zh", slug);
  if (!post) notFound();
  return <BlogArticle locale="zh" post={post} />;
}
