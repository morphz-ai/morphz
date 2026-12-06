import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { blogFor, blogsFor } from "@/lib/blog";
import { buildPageMetadata } from "@/lib/seo";
import { BlogArticle } from "../../../components/BlogShell";

export function generateStaticParams() {
  return blogsFor("en").map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const post = blogFor("en", slug);
  if (!post) return {};
  return buildPageMetadata({
    locale: "en",
    basePath: `/blog/${slug}`,
    title: post.title,
    description: post.description,
    type: "article",
    publishedTime: post.published,
    authors: [post.author],
  });
}

export default async function EnglishBlogPost({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = blogFor("en", slug);
  if (!post) notFound();
  return <BlogArticle locale="en" post={post} />;
}
