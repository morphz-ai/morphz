import type { Metadata } from "next";
import { buildPageMetadata } from "@/lib/seo";
import { BlogIndex } from "../../components/BlogShell";

export const metadata: Metadata = buildPageMetadata({
  locale: "en",
  basePath: "/blog",
  title: "Technical Articles",
  description: "Technical articles from the Morphz project on structured context, concurrent scheduling, governed execution, and computational models.",
});

export default function EnglishBlogPage() {
  return <BlogIndex locale="en" />;
}
