import type { MetadataRoute } from "next";
import { onlineExperiencePublished } from "@/lib/public-experience";
import { blogsFor } from "@/lib/blog";
import { docsFor } from "@/lib/docs";
import { standardsFor } from "@/lib/standards";
import { whitepapersFor } from "@/lib/whitepaper";

const origin = process.env.NEXT_PUBLIC_SITE_URL ?? "https://morphz.dev";

function absolute(path: string): string {
  return new URL(path, origin).toString();
}

function bilingualAlternates(basePath: string) {
  const zhUrl = absolute(basePath || "/");
  const enUrl = absolute(`/en${basePath}`);
  return {
    languages: {
      "zh-CN": zhUrl,
      en: enUrl,
      "x-default": enUrl,
    },
  };
}

export default function sitemap(): MetadataRoute.Sitemap {
  const zhDocs = docsFor("zh");
  const zhBlogs = blogsFor("zh");
  const zhStandards = standardsFor("zh");
  const zhWhitepapers = whitepapersFor("zh");
  const latestSiteDate = [
    ...zhBlogs.map((item) => item.published),
    ...zhDocs.map((item) => item.updated),
    ...zhStandards.map((item) => item.updated),
    ...zhWhitepapers.map((item) => item.published),
  ].sort().at(-1) ?? "2026-10-26";

  const bilingualPages = ["", ...(onlineExperiencePublished() ? ["/product"] : []), "/blog", "/paper", "/whitepaper", "/standards", "/docs", "/download"];
  const staticPages: MetadataRoute.Sitemap = bilingualPages.flatMap((path) => {
    const alternates = bilingualAlternates(path);
    return [
      {
        url: absolute(path || "/"),
        lastModified: latestSiteDate,
        changeFrequency: path === "" ? "weekly" : "monthly",
        priority: path === "" ? 1 : 0.8,
        alternates,
      },
      {
        url: absolute(`/en${path}`),
        lastModified: latestSiteDate,
        changeFrequency: path === "" ? "weekly" : "monthly",
        priority: path === "" ? 1 : 0.8,
        alternates,
      },
    ];
  });

  const docPages: MetadataRoute.Sitemap = zhDocs.flatMap(({ slug, updated }) => {
    const alternates = bilingualAlternates(`/docs/${slug}`);
    return [
      {
        url: absolute(`/docs/${slug}`),
        lastModified: updated,
        changeFrequency: "monthly",
        priority: 0.7,
        alternates,
      },
      {
        url: absolute(`/en/docs/${slug}`),
        lastModified: updated,
        changeFrequency: "monthly",
        priority: 0.7,
        alternates,
      },
    ];
  });

  const blogPages: MetadataRoute.Sitemap = zhBlogs.flatMap(({ slug, published }) => {
    const alternates = bilingualAlternates(`/blog/${slug}`);
    return [
      {
        url: absolute(`/blog/${slug}`),
        lastModified: published,
        changeFrequency: "yearly",
        priority: 0.7,
        alternates,
      },
      {
        url: absolute(`/en/blog/${slug}`),
        lastModified: published,
        changeFrequency: "yearly",
        priority: 0.7,
        alternates,
      },
    ];
  });

  const standardPages: MetadataRoute.Sitemap = zhStandards.flatMap(({ slug, updated }) => {
    const alternates = bilingualAlternates(`/standards/${slug}`);
    return [
      {
        url: absolute(`/standards/${slug}`),
        lastModified: updated,
        changeFrequency: "monthly",
        priority: 0.7,
        alternates,
      },
      {
        url: absolute(`/en/standards/${slug}`),
        lastModified: updated,
        changeFrequency: "monthly",
        priority: 0.7,
        alternates,
      },
    ];
  });

  const whitepaperPages: MetadataRoute.Sitemap = zhWhitepapers.flatMap(({ slug, published }) => {
    const alternates = bilingualAlternates(`/whitepaper/${slug}`);
    return [
      {
        url: absolute(`/whitepaper/${slug}`),
        lastModified: published,
        changeFrequency: "monthly",
        priority: 0.8,
        alternates,
      },
      {
        url: absolute(`/en/whitepaper/${slug}`),
        lastModified: published,
        changeFrequency: "monthly",
        priority: 0.8,
        alternates,
      },
    ];
  });

  return [...staticPages, ...whitepaperPages, ...docPages, ...blogPages, ...standardPages];
}
